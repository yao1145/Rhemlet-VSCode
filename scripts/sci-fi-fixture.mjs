import { copyFileSync, cpSync, mkdirSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';

const require = createRequire(import.meta.url);
const marketTheme = process.env.RHEMLET_TEST_THEME_DIR;
export const sciFiSource = marketTheme ? path.resolve(marketTheme)
  : path.join(path.dirname(require.resolve('@rhemlet/engine/package.json')), 'examples', 'sci-fi-theme', 'src');

// Use real theme CSS from the exact engine under test, in the directory
// format consumed by the extension. A Market checkout is optional.
export function materializeSciFiTheme(destination) {
  if (marketTheme) {
    cpSync(sciFiSource, destination, { recursive: true });
    return;
  }
  mkdirSync(destination, { recursive: true });
  copyFileSync(new URL('../tests/fixtures/sci-fi/theme.json', import.meta.url), path.join(destination, 'theme.json'));
  for (const name of ['tokens.css', 'components.css', 'notch.css', 'sci-fi.css']) {
    copyFileSync(path.join(sciFiSource, name), path.join(destination, name === 'sci-fi.css' ? 'theme.css' : name));
  }
}
