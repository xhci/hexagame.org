// The site's full address is written in the three files search engines
// read: robots.txt, sitemap.xml and the page. They must all agree, or a
// crawler is sent to a redirect.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const read = (path: string) => readFileSync(join(import.meta.dirname, '..', path), 'utf8');

/** The page's own address for itself, which the other two files must give too. */
const site = /<link rel="canonical" href="(https:\/\/[^"/]+\/)" \/>/.exec(read('web/index.html'))?.[1] ?? '';

/** Every value of `attribute` in the page's tags that also carry `key`="`name`". */
function tagValues(page: string, key: string, name: string, attribute: string): string[] {
  return [...page.matchAll(/<(?:meta|link)\b[^>]*>/g)]
    .map(([tag]) => tag)
    .filter(tag => tag.includes(` ${key}="${name}"`))
    .map(tag => new RegExp(`\\b${attribute}="([^"]*)"`).exec(tag)?.[1] ?? '');
}

test('robots.txt, sitemap.xml and the page name one site', () => {
  assert.ok(site, 'index.html has a canonical address: a site, and nothing after it');
  const sitemaps = [...read('web/robots.txt').matchAll(/^Sitemap: (\S+)$/gm)].map(m => m[1]);
  assert.deepEqual(sitemaps, [`${site}sitemap.xml`]);
  // The front page first, then the API's reference: each a page the site has.
  const [front, ...pages] = [...read('web/sitemap.xml').matchAll(/<loc>(.*?)<\/loc>/g)].map(m => m[1]);
  assert.equal(front, site);
  assert.ok(pages.length > 0, 'the sitemap lists the API reference');
  for (const address of pages) {
    assert.ok(address.startsWith(site), `${address} is on ${site}`);
    const path = address.slice(site.length);
    assert.ok(path.startsWith('api/'), `${address} is under /api/`);
    assert.ok(read(join('web', path.endsWith('/') ? `${path}index.html` : path)), `${address} is a page`);
  }
  const page = read('web/index.html');
  assert.deepEqual(tagValues(page, 'rel', 'canonical', 'href'), [site]);
  assert.deepEqual(tagValues(page, 'property', 'og:url', 'content'), [site]);
  for (const [, address] of page.matchAll(/(?:href|content)="(https:\/\/[^"]*)"/g)) {
    assert.ok(address.startsWith(site), `${address} is on ${site}`);
  }
});

test('the page has a description for search results', () => {
  const page = read('web/index.html');
  const [description, ...more] = tagValues(page, 'name', 'description', 'content');
  assert.ok(description, 'index.html has a description');
  assert.equal(more.length, 0, 'one description');
  // Longer than this and search results cut it off.
  assert.ok(description.length <= 160, `${description.length} characters`);
  assert.deepEqual(tagValues(page, 'property', 'og:description', 'content'), [description]);
});

test('the preview image is large enough for every link preview', () => {
  const page = read('web/index.html');
  const [image] = tagValues(page, 'property', 'og:image', 'content');
  assert.ok(image?.startsWith(site), 'index.html has an og:image on the site');
  // A PNG's width and height are the first two numbers of its IHDR chunk.
  const png = readFileSync(join(import.meta.dirname, '..', 'web', image.slice(site.length)));
  assert.equal(png.toString('latin1', 12, 16), 'IHDR', `${image} is a PNG`);
  const [width, height] = [png.readUInt32BE(16), png.readUInt32BE(20)];
  // Facebook shows no image under 200 by 200 pixels.
  assert.ok(width >= 200 && height >= 200, `${width} by ${height}`);
  assert.deepEqual(tagValues(page, 'property', 'og:image:width', 'content'), [String(width)]);
  assert.deepEqual(tagValues(page, 'property', 'og:image:height', 'content'), [String(height)]);
});
