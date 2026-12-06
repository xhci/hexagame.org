// The ID of a build of the page: a hash of the files a page runs. Two builds
// with the same ID behave the same in a browser, so a page from one has no
// reason to reload for the other. Icons, source maps and the files search
// engines read (robots.txt, sitemap.xml) are left out: none changes what a
// page does.

import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

/** In this order, each with its name, so a file's bytes can't pass for another's. */
export const RELEASE_FILES = ['index.html', 'main.js', 'style.css', 'theme.js'];

/**
 * The ID for the built files in `directory`: 12 hex digits. Call it before
 * index.html is given its ID.
 */
export function releaseId(directory: string): string {
  const hash = createHash('sha256');
  for (const name of RELEASE_FILES) {
    const bytes = readFileSync(join(directory, name));
    hash.update(`${name}\0${bytes.length}\0`).update(bytes);
  }
  return hash.digest('hex').slice(0, 12);
}
