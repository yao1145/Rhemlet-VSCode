import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

export function checkReleaseIdentity(pkg, expectedVersion) {
  if (pkg?.publisher !== 'rhemlet' || pkg?.name !== 'rhemlet-vscode') {
    throw new Error(`Expected extension rhemlet.rhemlet-vscode, found ${pkg?.publisher}.${pkg?.name}`);
  }
  if (!expectedVersion || pkg.version !== expectedVersion) {
    throw new Error(`Expected release version ${expectedVersion}, found ${pkg.version}`);
  }
}

export function checkReleaseRef(pkg, ref) {
  checkReleaseIdentity(pkg, pkg?.version);
  const tag = `v-rhemlet-${pkg.version}`;
  if (ref !== `refs/tags/${tag}`) {
    throw new Error(`Publish Rhemlet from refs/tags/${tag}, not ${ref}. Plain v<version> tags belong to the original extension.`);
  }
  return tag;
}

// vsce emits one Identity element. Its publisher/id/version are the identity
// VS Code installs, independent of the archive's filename and package.json.
export function checkVsixIdentity(xml, expectedVersion) {
  const elements = [...xml.matchAll(/<Identity\b([^>]+)>/g)];
  if (elements.length !== 1) throw new Error('Expected exactly one VSIX Identity element');
  const attrs = Object.fromEntries([...elements[0][1].matchAll(/\b(Id|Version|Publisher)\s*=\s*(["'])(.*?)\2/g)]
    .map(([, key, , value]) => [key, value]));
  checkReleaseIdentity({ publisher: attrs.Publisher, name: attrs.Id, version: attrs.Version }, expectedVersion);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
  if (process.argv[2] === '--tag-for-ref') console.log(checkReleaseRef(pkg, process.argv[3]));
  else checkReleaseIdentity(pkg, process.argv[2]);
}
