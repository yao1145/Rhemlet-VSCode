import { describe, expect, it } from 'vitest';
import { checkReleaseIdentity, checkVsixIdentity } from '../scripts/check-release-identity.mjs';

const target = { publisher: 'rhemlet', name: 'rhemlet-vscode', version: '0.1.0' };
const identity = '<Identity Language="en-US" Id="rhemlet-vscode" Version="0.1.0" Publisher="rhemlet" />';
describe('renamed Marketplace identity', () => {
  it('accepts the canonical package and VSIX identities', () => {
    expect(() => checkReleaseIdentity(target, '0.1.0')).not.toThrow();
    expect(() => checkVsixIdentity(identity, '0.1.0')).not.toThrow();
  });
  it('rejects the same version under the old publisher or extension name', () => {
    expect(() => checkReleaseIdentity({ ...target, name: 'reactive-md-vscode' }, '0.1.0')).toThrow();
    expect(() => checkVsixIdentity(identity.replace('Publisher="rhemlet"', 'Publisher="reactivemd"'), '0.1.0')).toThrow();
  });
  it('rejects missing, duplicate, and wrong-version archive identities', () => {
    for (const xml of ['', identity + identity, identity.replace('0.1.0', '0.1.1')])
      expect(() => checkVsixIdentity(xml, '0.1.0')).toThrow();
    expect(() => checkReleaseIdentity(target, '0.1.1')).toThrow();
  });
});
