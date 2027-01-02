/**
 * Shared atomic filesystem write helper (Node-only).
 */

import { randomBytes } from 'node:crypto';
import { mkdir, open, rename, unlink } from 'node:fs/promises';
import * as path from 'node:path';

/**
 * Atomically write `content` to `targetPath` by writing to a sibling temp file,
 * calling `fsync`, closing, and renaming over the destination. Cleans up the
 * temporary file on any error.
 */
export async function writeFileAtomically(
  targetPath: string,
  content: string | Uint8Array,
): Promise<void> {
  const dir = path.dirname(targetPath);
  await mkdir(dir, { recursive: true });
  const tempPath = `${targetPath}.rhm-tmp-${randomBytes(8).toString('hex')}`;
  let handle: Awaited<ReturnType<typeof open>> | undefined;
  try {
    handle = await open(tempPath, 'w');
    if (typeof content === 'string') {
      await handle.writeFile(content, 'utf8');
    } else {
      await handle.writeFile(content);
    }
    await handle.sync();
    await handle.close();
    handle = undefined;
    await rename(tempPath, targetPath);
  } catch (error) {
    if (handle !== undefined) {
      try {
        await handle.close();
      } catch {
        // Best-effort close before unlink.
      }
    }
    try {
      await unlink(tempPath);
    } catch {
      // Temp file may not exist yet or was already removed.
    }
    throw error;
  }
}
