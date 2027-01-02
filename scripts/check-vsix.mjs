#!/usr/bin/env node
/**
 * Pure Node ESM VSIX archive inspector for Rhemlet-VSCode.
 *
 * Parses the ZIP central directory directly using Node built-ins (`node:fs`,
 * `node:zlib`) with zero external dependencies, verifying size, required
 * extension files, absence of unwanted paths, and Marketplace / Open VSX
 * metadata inside `extension/package.json`.
 *
 * Usage:
 *   node scripts/check-vsix.mjs <path-to.vsix>
 */

import { existsSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { inflateRawSync } from 'node:zlib';
import { checkReleaseIdentity, checkVsixIdentity } from './check-release-identity.mjs';

const EOCD_SIGNATURE = 0x06054b50;
const CD_HEADER_SIGNATURE = 0x02014b50;
const LOCAL_HEADER_SIGNATURE = 0x04034b50;
const MAX_EOCD_SEARCH = 65_535 + 22;

const REQUIRED_EXTENSION_FILES = [
  ['package.json'],
  ['README.md', 'readme.md'],
  ['README-ch.md'],
  ['LICENSE', 'LICENSE.txt', 'license.txt'],
  ['THIRD_PARTY_NOTICES.md'],
  ['language-configuration.json'],
  ['syntaxes/rhemlet.tmLanguage.json'],
  ['media/icon.png'],
  ['media/preview-light.svg'],
  ['media/preview-dark.svg'],
  ['dist/extension.cjs'],
  ['dist/export.cjs'],
  ['dist/project-manager.cjs'],
  ['dist/worker/analysis-worker.mjs'],
  ['dist/worker/rhemlet-compiler-v3.wasm'],
  ['dist/webview/preview.js'],
  ['dist/webview/preview.css'],
  ['dist/assets/standalone.js'],
  ['dist/assets/styles.css'],
  ['dist/assets/print.css'],
];

const FORBIDDEN_TOP_LEVEL_DIRS = ['node_modules', 'src', 'tests', 'vendor', '.git'];

const FORBIDDEN_ANYWHERE_PATTERNS = [
  /\.map$/i,
  /^extension\/node_modules\/playwright-core\/types(?:\/|$)/,
  /^extension\/node_modules\/playwright-core\/lib\/vite(?:\/|$)/,
  /^extension\/node_modules\/playwright-core\/lib\/tools(?:\/|$)/,
  /^extension\/node_modules\/playwright-core\/bin(?:\/|$)/,
  /^extension\/node_modules\/playwright-core\/lib\/webp_codec\.wasm$/,
  /(?:^|\/)minimal\.css$/,
  /(?:^|\/)standalone\.css$/,
  /^extension\/dist\/assets\/THIRD_PARTY_NOTICES\.md$/,
];

function bytesToMiB(bytes) {
  return (bytes / (1024 * 1024)).toFixed(2);
}

function normalizeEntryName(name) {
  return name.replaceAll('\\', '/');
}

function isNonEmptyString(value) {
  return typeof value === 'string' && value.trim().length > 0;
}

/**
 * Parse ZIP Central Directory entries from an in-memory Buffer.
 */
function parseZipEntries(buffer) {
  const minOffset = Math.max(0, buffer.length - MAX_EOCD_SEARCH);
  let eocdOffset = -1;
  for (let offset = buffer.length - 22; offset >= minOffset; offset -= 1) {
    if (buffer.readUInt32LE(offset) === EOCD_SIGNATURE) {
      const commentLen = buffer.readUInt16LE(offset + 20);
      if (offset + 22 + commentLen === buffer.length) {
        eocdOffset = offset;
        break;
      }
    }
  }
  if (eocdOffset === -1) {
    throw new Error('Not a valid ZIP/VSIX archive: End of Central Directory record not found.');
  }

  const totalEntries = buffer.readUInt16LE(eocdOffset + 10);
  const cdSize = buffer.readUInt32LE(eocdOffset + 12);
  const cdOffset = buffer.readUInt32LE(eocdOffset + 16);

  if (totalEntries === 0xffff || cdSize === 0xffffffff || cdOffset === 0xffffffff) {
    throw new Error('ZIP64 archives are not supported by check-vsix.mjs.');
  }
  if (cdOffset + cdSize > buffer.length) {
    throw new Error('Corrupt ZIP/VSIX archive: central directory extends past end of file.');
  }

  const entries = [];
  let cursor = cdOffset;
  for (let i = 0; i < totalEntries; i += 1) {
    if (cursor + 46 > buffer.length) {
      throw new Error(`Corrupt ZIP/VSIX archive: truncated central directory entry #${i}.`);
    }
    const sig = buffer.readUInt32LE(cursor);
    if (sig !== CD_HEADER_SIGNATURE) {
      throw new Error(`Corrupt ZIP/VSIX archive: invalid central directory signature at offset ${cursor}.`);
    }

    const flags = buffer.readUInt16LE(cursor + 8);
    const method = buffer.readUInt16LE(cursor + 10);
    const compressedSize = buffer.readUInt32LE(cursor + 20);
    const uncompressedSize = buffer.readUInt32LE(cursor + 24);
    const nameLen = buffer.readUInt16LE(cursor + 28);
    const extraLen = buffer.readUInt16LE(cursor + 30);
    const commentLen = buffer.readUInt16LE(cursor + 32);
    const localHeaderOffset = buffer.readUInt32LE(cursor + 42);

    const nameStart = cursor + 46;
    const nameEnd = nameStart + nameLen;
    if (nameEnd + extraLen + commentLen > buffer.length) {
      throw new Error(`Corrupt ZIP/VSIX archive: truncated entry metadata #${i}.`);
    }

    const encoding = (flags & 0x0800) !== 0 ? 'utf8' : 'latin1';
    const rawName = buffer.toString(encoding, nameStart, nameEnd);
    const name = normalizeEntryName(rawName);

    entries.push({
      name,
      isDirectory: name.endsWith('/'),
      method,
      compressedSize,
      uncompressedSize,
      localHeaderOffset,
    });

    cursor = nameEnd + extraLen + commentLen;
  }

  return entries;
}

/**
 * Extract a single file's bytes from the archive (supports STORE and DEFLATE).
 */
function extractZipEntry(buffer, entry) {
  const offset = entry.localHeaderOffset;
  if (offset + 30 > buffer.length || buffer.readUInt32LE(offset) !== LOCAL_HEADER_SIGNATURE) {
    throw new Error(`Corrupt ZIP/VSIX archive: invalid local header for "${entry.name}".`);
  }
  const nameLen = buffer.readUInt16LE(offset + 26);
  const extraLen = buffer.readUInt16LE(offset + 28);
  const dataStart = offset + 30 + nameLen + extraLen;
  const dataEnd = dataStart + entry.compressedSize;
  if (dataEnd > buffer.length) {
    throw new Error(`Corrupt ZIP/VSIX archive: truncated payload for "${entry.name}".`);
  }
  const raw = buffer.subarray(dataStart, dataEnd);
  if (entry.method === 0) {
    return raw;
  }
  if (entry.method === 8) {
    return inflateRawSync(raw);
  }
  throw new Error(`Unsupported compression method ${entry.method} for "${entry.name}".`);
}

function validateMetadata(pkg, entryNames, failures) {
  const manifest = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
  try { checkReleaseIdentity(pkg, manifest.version); } catch (error) { failures.push(error.message); }
  for (const field of ['name', 'publisher', 'version', 'displayName', 'description', 'license', 'icon']) {
    if (!isNonEmptyString(pkg[field])) {
      failures.push(`package.json missing or empty required field: "${field}"`);
    }
  }

  if (isNonEmptyString(pkg.version) && !/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/.test(pkg.version)) {
    failures.push(`package.json "version" is not valid SemVer: "${pkg.version}"`);
  }

  if (isNonEmptyString(pkg.icon)) {
    const iconEntry = `extension/${normalizeEntryName(pkg.icon).replace(/^\.\//, '')}`;
    if (!entryNames.has(iconEntry)) {
      failures.push(`package.json "icon" points to missing VSIX entry: "${iconEntry}"`);
    }
  }

  const repo = pkg.repository;
  const validRepo =
    isNonEmptyString(repo) ||
    (repo && typeof repo === 'object' && !Array.isArray(repo) && isNonEmptyString(repo.url));
  if (!validRepo) {
    failures.push('package.json missing valid "repository" field (URL string or { url }).');
  }

  if (!pkg.engines || typeof pkg.engines !== 'object' || !isNonEmptyString(pkg.engines.vscode)) {
    failures.push('package.json missing or empty required field: "engines.vscode"');
  }

  if (
    !Array.isArray(pkg.categories) ||
    pkg.categories.length === 0 ||
    !pkg.categories.every(isNonEmptyString)
  ) {
    failures.push('package.json "categories" must be a non-empty array of strings.');
  }

  const untrusted = pkg.capabilities?.untrustedWorkspaces;
  const validSupported =
    untrusted &&
    typeof untrusted === 'object' &&
    (untrusted.supported === true || untrusted.supported === false || untrusted.supported === 'limited');
  if (!validSupported) {
    failures.push(
      'package.json missing valid "capabilities.untrustedWorkspaces.supported" (true | false | "limited").',
    );
  }
}

function main() {
  const manifest = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
  const targetArg = process.argv[2] ?? `${manifest.name}-${manifest.version}.vsix`;
  const vsixPath = path.resolve(targetArg);
  if (!existsSync(vsixPath)) {
    process.stderr.write(`VSIX check failed: file not found: ${vsixPath}\n`);
    process.exitCode = 1;
    return;
  }

  const stats = statSync(vsixPath);
  const buffer = readFileSync(vsixPath);
  const failures = [];

  if (stats.size === 0) {
    failures.push('VSIX archive is empty (0 bytes).');
  }

  const entries = parseZipEntries(buffer);
  const fileEntries = entries.filter((entry) => !entry.isDirectory);
  const entryNames = new Set(fileEntries.map((entry) => entry.name));

  // 1. Check required files under extension/.
  const missingFiles = [];
  for (const candidates of REQUIRED_EXTENSION_FILES) {
    const matched = candidates.some((rel) => entryNames.has(`extension/${rel}`));
    if (!matched) {
      const label = candidates.map((rel) => `extension/${rel}`).join(' | ');
      missingFiles.push(label);
      failures.push(`Missing required file in VSIX: ${label}`);
    }
  }

  // 2. Check no unwanted directories, dead playwright-core subtrees, unused CSS, duplicate notices, or source maps are packed.
  // Only the minimal runtime files of `playwright-core` are allowed under node_modules/.
  const unwantedFiles = [];
  const forbiddenPattern = new RegExp(`^(?:extension/)?(?:${FORBIDDEN_TOP_LEVEL_DIRS.map((d) => d.replace('.', '\\.')).join('|')})(?:/|$)`);
  for (const name of entryNames) {
    if (FORBIDDEN_ANYWHERE_PATTERNS.some((re) => re.test(name))) {
      unwantedFiles.push(name);
      continue;
    }
    if (name.startsWith('extension/node_modules/playwright-core/')) {
      continue;
    }
    if (forbiddenPattern.test(name)) {
      unwantedFiles.push(name);
    }
  }
  if (!entryNames.has('extension/node_modules/playwright-core/package.json')) {
    failures.push('Missing bundled PDF driver in VSIX: extension/node_modules/playwright-core/package.json');
  }
  if (unwantedFiles.length > 0) {
    failures.push(
      `Found ${unwantedFiles.length} unwanted file(s) in VSIX (sample: ${unwantedFiles.slice(0, 8).join(', ')})`,
    );
  }

  // 3. Validate Marketplace & Open VSX metadata from packaged extension/package.json.
  let pkg = null;
  const pkgEntry = fileEntries.find((entry) => entry.name === 'extension/package.json');
  if (pkgEntry) {
    try {
      const pkgText = extractZipEntry(buffer, pkgEntry).toString('utf8');
      pkg = JSON.parse(pkgText);
      validateMetadata(pkg, entryNames, failures);
    } catch (error) {
      failures.push(`Failed to read/parse extension/package.json: ${error.message}`);
    }
  }

  const identityEntry = fileEntries.find((entry) => entry.name === 'extension.vsixmanifest');
  if (!identityEntry) failures.push('Missing extension.vsixmanifest');
  else if (pkg) {
    try { checkVsixIdentity(extractZipEntry(buffer, identityEntry).toString('utf8'), pkg.version); }
    catch (error) { failures.push(`extension.vsixmanifest: ${error.message}`); }
  }

  // Print concise report.
  process.stdout.write(`VSIX: ${vsixPath}\n`);
  process.stdout.write(`Size: ${stats.size} bytes (${bytesToMiB(stats.size)} MiB)\n`);
  process.stdout.write(`Files: ${fileEntries.length} (${entries.length} total entries)\n`);
  if (pkg) {
    process.stdout.write(
      `Package: ${pkg.publisher ?? '?'}.${pkg.name ?? '?'}@${pkg.version ?? '?'} (engines.vscode=${pkg.engines?.vscode ?? '?'})\n`,
    );
  }
  process.stdout.write(
    `Required files: ${REQUIRED_EXTENSION_FILES.length - missingFiles.length}/${REQUIRED_EXTENSION_FILES.length}\n`,
  );
  process.stdout.write(`Unwanted files: ${unwantedFiles.length}\n`);

  if (failures.length > 0) {
    for (const failure of failures) {
      process.stderr.write(`FAIL: ${failure}\n`);
    }
    process.exitCode = 1;
    return;
  }

  process.stdout.write('VSIX check passed.\n');
}

try {
  main();
} catch (error) {
  process.stderr.write(`VSIX check failed: ${error?.stack ?? error}\n`);
  process.exitCode = 1;
}
