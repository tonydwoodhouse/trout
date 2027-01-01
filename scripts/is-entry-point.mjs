// Whether the module at `moduleUrl` is the script Node was started with, as
// opposed to one imported for its helpers. Real paths are compared, so a script
// started through a symlink (the macOS temporary folder is one) still counts.
// When argv[1] is not a file, as with code read from stdin, nothing is.

import { realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

export function isEntryPoint(moduleUrl) {
  if (!process.argv[1]) return false;
  try {
    return realpathSync(process.argv[1]) === realpathSync(fileURLToPath(moduleUrl));
  } catch {
    return false;
  }
}
