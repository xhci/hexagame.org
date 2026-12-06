// Built assets are loaded once; serving them has no application startup effects.

import { createHash } from 'node:crypto';
import { readFileSync, readdirSync } from 'node:fs';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { extname, join } from 'node:path';
import { pageHeaders } from './headers.ts';
import { releaseOf } from '../shared/release.ts';

const TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.map': 'application/json',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  // robots.txt and sitemap.xml, for search engines.
  '.txt': 'text/plain; charset=utf-8',
  '.xml': 'application/xml; charset=utf-8',
};

export interface Asset {
  type: string;
  etag: string;
  identity: Buffer;
  gzip: Buffer;
  br: Buffer;
}

/**
 * Reads the client and the compressed copies the build made of each file.
 * Compressing here instead would hold about 11 MB for the life of the process.
 */
export function loadSite(directory: string): Map<string, Asset> {
  const stale = `Run "npm run build" first.`;
  let names: string[];
  try {
    names = readdirSync(directory);
  } catch {
    throw new Error(`${directory} is missing. ${stale}`);
  }
  const compressed = (name: string): Buffer => {
    try {
      return readFileSync(join(directory, name));
    } catch {
      throw new Error(`${directory} has no ${name}. ${stale}`);
    }
  };
  const assets = new Map<string, Asset>();
  for (const name of names) {
    if (/\.(gz|br)$/.test(name)) continue;
    const identity = readFileSync(join(directory, name));
    assets.set(`/${name}`, {
      type: TYPES[extname(name)] ?? 'application/octet-stream',
      etag: `"${createHash('sha1').update(identity).digest('base64url')}"`,
      identity,
      gzip: compressed(`${name}.gz`),
      br: compressed(`${name}.br`),
    });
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
  const index = assets.get('/index.html');
  return index && releaseOf(index.identity.toString('utf8'));
}

export function serveAsset(
  request: IncomingMessage,
  response: ServerResponse,
  path: string,
  assets: ReadonlyMap<string, Asset>,
): void {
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
    ...pageHeaders(request.headers.host),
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
  headers['content-length'] = String(body.length);
  response.writeHead(200, headers).end(request.method === 'HEAD' ? undefined : body);
}
