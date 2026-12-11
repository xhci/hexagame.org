// Builds what runs in production:
//   web/dist        the browser client, with each file also compressed
//   web/dist/api    the API's spec, made from the code (scripts/api), and the
//                   pages at /api/ that show it (web/api), in the same way
//   dist/server.js  the server as plain JavaScript
// Both are done here and not at startup because doing them in the server
// costs memory it never gives back.

import { Parser, stringify } from '@asyncapi/parser';
import { build } from 'esbuild';
import { cpSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { brotliCompressSync, constants, gzipSync } from 'node:zlib';
import { withRelease } from '../shared/release.ts';
import { apiSpecs, specYaml } from './api/spec.ts';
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
await buildApiReference();
// The page's release: the server reads it from here and tells every page that
// connects, and a page from another release reloads itself. Written before
// the files are compressed.
const release = releaseId('web/dist');
writeFileSync('web/dist/index.html', withRelease(readFileSync('web/dist/index.html', 'utf8'), release));

// backend/server.ts serves these as they are, so it never compresses anything.
for (const entry of readdirSync('web/dist', { recursive: true, withFileTypes: true })) {
  if (!entry.isFile()) continue;
  const name = join(entry.parentPath, entry.name);
  const identity = readFileSync(name);
  writeFileSync(`${name}.gz`, gzipSync(identity, { level: 9 }));
  writeFileSync(
    `${name}.br`,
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

/**
 * The API's reference, at /api/: its spec, made from the code, a page for each
 * half, and the viewer each page draws its half with, in a folder with its
 * licence. The WebSocket's half is parsed here, so its page needn't: the
 * build stops if it isn't valid AsyncAPI.
 */
async function buildApiReference() {
  mkdirSync('web/dist/api');
  for (const file of ['index.html', 'http.html', 'docs.css']) {
    cpSync(`web/api/${file}`, `web/dist/api/${file}`);
  }
  const specs = apiSpecs();
  const asyncapi = specYaml(specs.asyncapi);
  writeFileSync('web/dist/api/asyncapi.yaml', asyncapi);
  writeFileSync('web/dist/api/openapi.yaml', specYaml(specs.openapi));
  await build({
    entryPoints: ['web/api/socket.ts', 'web/api/http.ts'],
    outdir: 'web/dist/api',
    bundle: true,
    format: 'iife',
    target: 'es2022',
    minify: true,
  });
  const viewers = {
    'swagger-ui': [
      'node_modules/swagger-ui-dist',
      ['swagger-ui-bundle.js', 'swagger-ui-bundle.js.LICENSE.txt', 'swagger-ui.css', 'LICENSE', 'NOTICE'],
    ],
    'asyncapi-react': [
      'node_modules/@asyncapi/react-component',
      [
        'browser/standalone/without-parser.js',
        'browser/standalone/without-parser.js.LICENSE.txt',
        'styles/default.min.css',
        'LICENSE',
      ],
    ],
  };
  for (const [folder, [from, files]] of Object.entries(viewers)) {
    mkdirSync(`web/dist/api/${folder}`);
    for (const file of files) {
      // LICENSE and NOTICE get an extension, so they are served as text.
      const name = basename(file).replace(/^(LICENSE|NOTICE)$/, '$1.txt');
      cpSync(`${from}/${file}`, `web/dist/api/${folder}/${name}`);
    }
  }
  const { document, diagnostics } = await new Parser().parse(asyncapi);
  const errors = diagnostics.filter(d => d.severity === 0);
  if (!document || errors.length) {
    const lines = errors.map(e => `  ${e.path.join('.')}: ${e.message}`);
    throw new Error(`The WebSocket's spec is not valid AsyncAPI:\n${lines.join('\n')}`);
  }
  writeFileSync(
    'web/dist/api/asyncapi-document.js',
    `var asyncapiDocument = ${JSON.stringify(stringify(document))};\n`,
  );
  console.log('Built web/dist/api');
}
