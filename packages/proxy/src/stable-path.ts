/**
 * A path that still leads to the program after it is upgraded.
 *
 * Homebrew keeps every version in a folder of its own
 * (`<prefix>/Cellar/<formula>/<version>/...`), deletes the old one on an
 * upgrade, and keeps `<prefix>/opt/<formula>` pointing at the current one. What
 * outlives this process, a login item above all, has to name the second.
 */

import * as fs from 'node:fs';

export function stablePath(file: string, realpath: (p: string) => string = fs.realpathSync): string {
  const match = /^(.*)\/Cellar\/([^/]+)\/[^/]+\/(.+)$/.exec(file);
  if (!match) return file;
  const linked = `${match[1]}/opt/${match[2]}/${match[3]}`;
  try {
    return realpath(linked) === realpath(file) ? linked : file;
  } catch {
    return file;
  }
}
