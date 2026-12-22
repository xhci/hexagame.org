// Response headers that limit what a page of ours can do, and who can embed it.
//
// The client builds its pages as HTML strings and escapes every string the
// server sends it. The policy here is the backstop for the day one is missed:
// a script injected into the page could read every seat token the browser
// holds, so the browser is told to run no script but our own file and to talk
// to no server but this one.

/**
 * What the browser may load and connect to from our pages:
 *
 *   script-src 'self'       only main.js and theme.js: no inline script, no eval, no other site's
 *   style-src               style.css, plus the style="…" attributes the client writes
 *   connect-src             fetch and the WebSocket, to this server only
 *   frame-ancestors 'none'  no site may show the game in a frame
 *   base-uri, form-action   an injected <base> or <form> can't send anything elsewhere
 *
 * `host` is the request's Host header. Older Safari doesn't take 'self' to
 * cover WebSockets, so the socket's address is listed as well, when the header
 * is a plain host name (it goes into a header, so anything else is left out).
 */
export function contentSecurityPolicy(host: string | undefined): string {
  const sockets = host && /^[a-z0-9.-]+(:\d{1,5})?$/i.test(host) ? ` ws://${host} wss://${host}` : '';
  return [
    "default-src 'none'",
    "script-src 'self'",
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' data:",
    `connect-src 'self'${sockets}`,
    "frame-ancestors 'none'",
    "base-uri 'none'",
    "form-action 'self'",
  ].join('; ');
}

/** Headers for every page and file we serve. */
export function pageHeaders(host: string | undefined): Record<string, string> {
  return {
    'content-security-policy': contentSecurityPolicy(host),
    'x-content-type-options': 'nosniff',
    // For browsers that predate frame-ancestors.
    'x-frame-options': 'DENY',
    // A page's address has its game's ID in the fragment, which a Referer never holds; this keeps
    // the rest of the address to ourselves too. The page's own requests to /status and /queue do
    // carry the ID, so a proxy's logs may hold it (README.md).
    'referrer-policy': 'no-referrer',
  };
}
