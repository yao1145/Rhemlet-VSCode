import { existsSync, readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * Keep vendor/ strictly scoped to the active candidate archives referenced by
 * package.json: every referenced file must exist, no orphaned .tgz archives may
 * remain directly under vendor/, and at most one archive per package name is allowed.
 */

const root = path.resolve(fileURLToPath(new URL('..', import.meta.url)));
const vendorDir = path.join(root, 'vendor');
const packageJsonPath = path.join(root, 'package.json');

const HASHED_ARCHIVE_PATTERN = /^(.+?)-\d+\.\d+\.\d+(?:-[0-9A-Za-z.]+)?-[a-f0-9]{12}\.tgz$/;
const SEMVER_ARCHIVE_PATTERN = /^(.+?)-\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?\.tgz$/;

function parsePackagePrefix(filename, knownNames) {
  const hashedMatch = HASHED_ARCHIVE_PATTERN.exec(filename);
  if (hashedMatch) return hashedMatch[1];

  const semverMatch = SEMVER_ARCHIVE_PATTERN.exec(filename);
  if (semverMatch) return semverMatch[1];

  const matched = knownNames.find((name) => filename.startsWith(`${name}-`));
  if (matched) return matched;

  return null;
}

const pkg = JSON.parse(readFileSync(packageJsonPath, 'utf8'));
const failures = [];
const fail = (message) => failures.push(message);

const activeRefs = [];
const knownNames = [];

for (const section of ['dependencies', 'devDependencies']) {
  const deps = pkg[section];
  if (!deps || typeof deps !== 'object') continue;
  for (const [depName, specifier] of Object.entries(deps)) {
    if (typeof specifier !== 'string' || !specifier.startsWith('file:vendor/')) continue;
    const relativeToVendor = specifier.slice('file:vendor/'.length);
    activeRefs.push({ section, depName, specifier, relativeToVendor });
    if (!knownNames.includes(depName)) knownNames.push(depName);
  }
}

knownNames.sort((a, b) => b.length - a.length);

const activeDirectFilenames = new Set();

for (const ref of activeRefs) {
  const targetPath = path.resolve(vendorDir, ref.relativeToVendor);
  if (!existsSync(targetPath)) {
    fail(`${ref.section}.${ref.depName} references missing archive: ${ref.specifier}.`);
  }
  if (!ref.relativeToVendor.includes('/')) {
    activeDirectFilenames.add(ref.relativeToVendor);
  }
}

let diskArchives = [];
if (!existsSync(vendorDir)) {
  if (activeRefs.length > 0) {
    fail('vendor/ directory is missing.');
  }
} else {
  const entries = readdirSync(vendorDir, { withFileTypes: true });
  diskArchives = entries
    .filter((entry) => entry.isFile() && entry.name.endsWith('.tgz'))
    .map((entry) => entry.name)
    .sort();
}

for (const filename of diskArchives) {
  if (!activeDirectFilenames.has(filename)) {
    fail(`vendor/${filename} is not referenced by dependencies or devDependencies in package.json.`);
  }
}

const archivesByPrefix = new Map();
for (const filename of diskArchives) {
  const prefix = parsePackagePrefix(filename, knownNames);
  if (!prefix) {
    fail(`vendor/${filename} does not match expected archive naming pattern.`);
    continue;
  }
  const list = archivesByPrefix.get(prefix) ?? [];
  list.push(filename);
  archivesByPrefix.set(prefix, list);
}

for (const [prefix, files] of [...archivesByPrefix.entries()].sort(([a], [b]) => a.localeCompare(b))) {
  if (files.length > 1) {
    fail(`multiple archives found for package "${prefix}" in vendor/: ${files.join(', ')}.`);
  }
}

if (failures.length > 0) {
  for (const message of failures) {
    process.stderr.write(`vendor check failed: ${message}\n`);
  }
  process.exitCode = 1;
} else {
  process.stdout.write(
    `vendor check passed: ${diskArchives.length} active archive${diskArchives.length === 1 ? '' : 's'} in vendor/.\n`,
  );
}
