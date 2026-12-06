// Which build of the page this is, and what a page does when the server is
// on another.
//
// The build writes a short ID into index.html, made from the files a page
// runs (scripts/release-id.ts). The server reads it from the index.html it
// serves and sends it with every ticket for the line. A page whose own ID
// differs was loaded from another release, and reloads itself.

/** What web/index.html holds until the build writes the ID. */
export const RELEASE_PLACEHOLDER = 'dev';

const META = /<meta name="hexagame-release" content="([^"]*)" \/>/g;

/** The release an index.html was built as, or undefined if it doesn't say. */
export function releaseOf(html: string): string | undefined {
  return [...html.matchAll(META)][0]?.[1];
}

/**
 * `html` with its release set to `id`. It must have the tag exactly once: a
 * second one would be a second answer.
 */
export function withRelease(html: string, id: string): string {
  if (!/^[0-9a-f]+$/.test(id)) throw new Error(`A release ID is hex digits, not "${id}".`);
  if ([...html.matchAll(META)].length !== 1) {
    throw new Error('index.html must have exactly one hexagame-release meta tag.');
  }
  return html.replace(META, `<meta name="hexagame-release" content="${id}" />`);
}

/**
 * What a page should do on hearing the server's release:
 *
 *   none     they match, or one of them doesn't say (a server from before
 *            this, or a page that couldn't read its own)
 *   reload   they differ: load the page again, which brings the server's
 *            release
 *   stale    they differ although this page already reloaded for that very
 *            release. Something is serving it an old page, and reloading
 *            again would loop.
 */
export type ReleaseAction = 'none' | 'reload' | 'stale';

/**
 * What a page of release `own` should do on hearing the server is on
 * `server`. `reloadedFor` is the server release this tab last reloaded for,
 * or ''.
 */
export function releaseAction(own: string, server: unknown, reloadedFor: string): ReleaseAction {
  if (typeof server !== 'string' || !server || !own || server === own) return 'none';
  return reloadedFor === server ? 'stale' : 'reload';
}
