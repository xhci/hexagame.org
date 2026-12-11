// Built assets are loaded once; serving them has no application startup effects.

import { createHash } from 'node:crypto';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { readFile, stat } from 'node:fs/promises';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { dirname, extname, join, relative, sep } from 'node:path';
import { pageHeaders } from './headers.ts';
import { releaseOf } from '../shared/release.ts';

const TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.map': 'application/json',
  '.json': 'application/json',
  // The API's spec, which the build makes from the code (scripts/api).
  '.yaml': 'application/yaml; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  // robots.txt and sitemap.xml, for search engines.
  '.txt': 'text/plain; charset=utf-8',
  '.xml': 'application/xml; charset=utf-8',
};

/** One copy of a file: its bytes, or, for a file kept on disk (ON_DISK), where it is. */
type Body = Buffer | { path: string };

export interface Asset {
  type: string;
  etag: string;
  /** The file, and the copies the build compressed. */
  identity: Body;
  gzip: Body;
  br: Body;
  /** Served under sandboxPolicy (backend/headers.ts), not our pages' own. */
  sandboxed: boolean;
}

/**
 * Pages that run in a sandbox, by path: the WebSocket reference, whose viewer
 * needs what our pages never allow (backend/headers.ts).
 */
const SANDBOXED = new Set(['/api/index.html']);

/**
 * Files read from disk each time they are asked for, not held for the life of
 * the process: the API's reference (web/api). Its viewers are most of the
 * site's bytes, about 7 MB with their compressed copies against the game's
 * 1 MB, and few people read it.
 */
const ON_DISK = /^api\//;

/**
 * Reads the client and the compressed copies the build made of each file,
 * those in folders too. A folder's index.html is also its own address, with
 * and without the slash. Compressing here instead would hold about 11 MB for
 * the life of the process.
 */
export function loadSite(directory: string): Map<string, Asset> {
  const stale = `Run "npm run build" first.`;
  let names: string[];
  try {
    names = readdirSync(directory, { recursive: true, withFileTypes: true })
      .filter(entry => entry.isFile())
      .map(entry => relative(directory, join(entry.parentPath, entry.name)).split(sep).join('/'));
  } catch {
    throw new Error(`${directory} is missing. ${stale}`);
  }
  const body = (name: string, onDisk: boolean): Body => {
    const path = join(directory, name);
    try {
      if (!onDisk) return readFileSync(path);
      // It must be there now, as a file held in memory must.
      statSync(path);
      return { path };
    } catch {
      throw new Error(`${directory} has no ${name}. ${stale}`);
    }
  };
  const assets = new Map<string, Asset>();
  for (const name of names) {
    if (/\.(gz|br)$/.test(name)) continue;
    const onDisk = ON_DISK.test(name);
    // Read whole once, for its ETag, even if it is then kept on disk.
    const identity = readFileSync(join(directory, name));
    const asset: Asset = {
      type: TYPES[extname(name)] ?? 'application/octet-stream',
      etag: `"${createHash('sha1').update(identity).digest('base64url')}"`,
      identity: onDisk ? body(name, true) : identity,
      gzip: body(`${name}.gz`, onDisk),
      br: body(`${name}.br`, onDisk),
      sandboxed: SANDBOXED.has(`/${name}`),
    };
    assets.set(`/${name}`, asset);
    if (name.endsWith('/index.html')) {
      const folder = `/${dirname(name)}`;
      assets.set(folder, asset);
      assets.set(`${folder}/`, asset);
    }
  }
  const index = assets.get('/index.html');
  if (!index) throw new Error(`${directory} has no index.html. ${stale}`);
  assets.set('/', index);
  return assets;
}

/**
 * The release of the page being served, read from its index.html, where the
 * build wrote it. Undefined for a site built before pages had one.
 */
export function siteRelease(assets: ReadonlyMap<string, Asset>): string | undefined {
  const page = assets.get('/index.html')?.identity;
  return Buffer.isBuffer(page) ? releaseOf(page.toString('utf8')) : undefined;
}

export async function serveAsset(
  request: IncomingMessage,
  response: ServerResponse,
  path: string,
  assets: ReadonlyMap<string, Asset>,
): Promise<void> {
  const asset = assets.get(path);
  if (!asset) {
    response.writeHead(404, { 'content-type': 'text/plain' }).end('Not found');
    return;
  }
  // File names are not fingerprinted, so browsers revalidate on every load;
  // an unchanged file costs a bodiless 304.
  const headers: Record<string, string> = {
    'content-type': asset.type,
    etag: asset.etag,
    'cache-control': 'no-cache',
    vary: 'accept-encoding',
    ...pageHeaders(request.headers.host, asset.sandboxed),
  };
  if (request.headers['if-none-match'] === asset.etag) {
    response.writeHead(304, headers).end();
    return;
  }
  const accepts = String(request.headers['accept-encoding'] ?? '');
  let body = asset.identity;
  if (/\bbr\b/.test(accepts)) {
    body = asset.br;
    headers['content-encoding'] = 'br';
  } else if (/\bgzip\b/.test(accepts)) {
    body = asset.gzip;
    headers['content-encoding'] = 'gzip';
  }
  // A file on disk is measured and read now, not when the server started: a
  // build since then may have rewritten it. One that can't be read now fails
  // the request, before anything is sent.
  if (request.method === 'HEAD') {
    headers['content-length'] = String(Buffer.isBuffer(body) ? body.length : (await stat(body.path)).size);
    response.writeHead(200, headers).end();
    return;
  }
  const bytes = Buffer.isBuffer(body) ? body : await readFile(body.path);
  headers['content-length'] = String(bytes.length);
  response.writeHead(200, headers).end(bytes);
}
