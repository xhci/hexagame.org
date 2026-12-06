// A page's release: how the build names it, how the server reads it, and what
// a page does on hearing the server's.

import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { RELEASE_FILES, releaseId } from '../scripts/release-id.ts';
import { RELEASE_PLACEHOLDER, releaseAction, releaseOf, withRelease } from '../shared/release.ts';

const source = readFileSync(new URL('../web/index.html', import.meta.url), 'utf8');

test('web/index.html holds the placeholder the build replaces, once', () => {
  assert.equal(releaseOf(source), RELEASE_PLACEHOLDER);
  const built = withRelease(source, '0123456789ab');
  assert.equal(releaseOf(built), '0123456789ab');
  assert.equal(built.length, source.length - RELEASE_PLACEHOLDER.length + 12, 'nothing else in the page changes');
  assert.equal(releaseOf(withRelease(built, 'ffff')), 'ffff');
});

test('a page with no release tag, or two, or an ID that is not hex, is refused', () => {
  assert.equal(releaseOf('<html>Hexagame</html>'), undefined);
  assert.throws(() => withRelease('<html>Hexagame</html>', 'abc123'), /exactly one/);
  assert.throws(() => withRelease(source + source, 'abc123'), /exactly one/);
  assert.throws(() => withRelease(source, 'abc" /><script>'), /hex digits/);
  assert.throws(() => withRelease(source, ''), /hex digits/);
});

test('a build\'s ID changes with any file a page runs, and with nothing else', t => {
  const directory = mkdtempSync(join(tmpdir(), 'hexagame-release-id-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const write = (name: string, text: string) => writeFileSync(join(directory, name), text);
  for (const name of RELEASE_FILES) write(name, `the ${name} of one build`);
  const id = releaseId(directory);
  assert.match(id, /^[0-9a-f]{12}$/);
  assert.equal(releaseId(directory), id, 'the same files give the same ID');
  for (const extra of ['main.js.map', 'favicon.svg', 'og-image.png', 'robots.txt', 'sitemap.xml', 'index.html.gz']) {
    write(extra, 'changed');
  }
  assert.equal(
    releaseId(directory),
    id,
    'a source map, an icon, the search engines\' files and a compressed copy are not part of it',
  );
  for (const name of RELEASE_FILES) {
    write(name, `the ${name} of another build`);
    assert.notEqual(releaseId(directory), id, `${name} is part of it`);
    write(name, `the ${name} of one build`);
  }
  assert.equal(releaseId(directory), id);
  // The same bytes under another name are another build.
  write('main.js', 'the style.css of one build');
  write('style.css', 'the main.js of one build');
  assert.notEqual(releaseId(directory), id);
});

test('a page reloads for a release that is not its own, once for each', () => {
  assert.equal(releaseAction('aaa', 'aaa', ''), 'none');
  assert.equal(releaseAction('aaa', 'bbb', ''), 'reload');
  assert.equal(releaseAction('aaa', 'bbb', 'bbb'), 'stale', 'it already reloaded for that one');
  assert.equal(releaseAction('aaa', 'ccc', 'bbb'), 'reload', 'a later one');
  assert.equal(releaseAction('aaa', 'aaa', 'aaa'), 'none');
});

test('a server or a page that does not say its release changes nothing', () => {
  for (const server of [undefined, null, '', 7, { release: 'bbb' }]) {
    assert.equal(releaseAction('aaa', server, ''), 'none');
  }
  assert.equal(releaseAction('', 'bbb', ''), 'none');
});
