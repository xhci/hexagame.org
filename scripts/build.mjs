// Builds what runs in production:
//   web/dist        the browser client, with each file also compressed
//   dist/server.js  the server as plain JavaScript
// Both are done here and not at startup because doing them in the server
// costs memory it never gives back.

import { build } from 'esbuild';
import { cpSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { brotliCompressSync, constants, gzipSync } from 'node:zlib';
import { withRelease } from '../shared/release.ts';
import { releaseId } from './release-id.ts';

rmSync('web/dist', { recursive: true, force: true });
mkdirSync('web/dist', { recursive: true });
await build({
  entryPoints: ['web/src/main.ts'],
  outfile: 'web/dist/main.js',
  bundle: true,
  format: 'esm',
  target: 'es2022',
  minify: true,
  sourcemap: true,
});
// A plain script, not a module, so it runs before the page is first drawn.
await build({
  entryPoints: ['web/src/theme.ts'],
  outfile: 'web/dist/theme.js',
  bundle: true,
  format: 'iife',
  target: 'es2022',
  minify: true,
  sourcemap: true,
});
// Not bundled, so url(#…) and other references are left as written.
await build({
  entryPoints: ['web/style.css'],
  outfile: 'web/dist/style.css',
  minify: true,
  sourcemap: true,
});
cpSync('web/index.html', 'web/dist/index.html');
// Icons, and the files search engines read. None is in the release: none
// changes what a page does.
for (const file of [
  'favicon.svg',
  'favicon.ico',
  'apple-touch-icon.png',
  'og-image.png',
  'robots.txt',
  'sitemap.xml',
]) {
  cpSync(`web/${file}`, `web/dist/${file}`);
}
// The page's release: the server reads it from here and tells every page that
// connects, and a page from another release reloads itself. Written before
// the files are compressed.
const release = releaseId('web/dist');
writeFileSync('web/dist/index.html', withRelease(readFileSync('web/dist/index.html', 'utf8'), release));

// backend/server.ts serves these as they are, so it never compresses anything.
for (const name of readdirSync('web/dist')) {
  const identity = readFileSync(`web/dist/${name}`);
  writeFileSync(`web/dist/${name}.gz`, gzipSync(identity, { level: 9 }));
  writeFileSync(
    `web/dist/${name}.br`,
    brotliCompressSync(identity, {
      params: { [constants.BROTLI_PARAM_SIZE_HINT]: identity.length },
    }),
  );
}
console.log(`Built web/dist (release ${release})`);

// One file, next to node_modules, so the packages it imports still resolve.
// Not minified, so a stack trace from production can be read.
rmSync('dist', { recursive: true, force: true });
await build({
  entryPoints: ['backend/server.ts'],
  outfile: 'dist/server.js',
  bundle: true,
  packages: 'external',
  platform: 'node',
  format: 'esm',
  target: 'node24',
});
console.log('Built dist/server.js');
