import * as http from 'http';
import { AddressInfo } from 'net';

/**
 * Problems found by benchmarking Scout against the GOV.UK accessibility-tool-audit test pages
 * (alphagov.github.io/accessibility-tool-audit):
 *
 * - /structure has problems only axe's best-practice rules catch (skipped heading level,
 *   empty heading, positive tabindex, empty table header). Scout ran WCAG rules only and
 *   missed all of them.
 * - /blip drops connections for its first second only, like the Wi-Fi blip that turned
 *   six healthy test pages into high-severity "Page failed to load" findings.
 * - /down drops the connection every time. Scout used to analyze whatever the browser was
 *   showing after the failed load (the previous page, or Chrome's error screen), which
 *   reported it as a duplicate of the previous page or as "changed while being checked".
 */

const page = (title: string, body: string, outside = '') =>
  '<!doctype html><html lang="en"><head><meta charset="utf-8">'
  + `<meta name="viewport" content="width=device-width, initial-scale=1"><title>${title}</title></head><body>`
  + `<header><nav aria-label="Main">
       <a href="/structure">Structure</a> <a href="/blip">Blip</a> <a href="/down">Down</a> <a href="/about">About</a>
     </nav></header><main><h1>${title}</h1>${body}</main>${outside}</body></html>`;

export async function startBenchmarkSite(): Promise<{ origin: string; hits: Record<string, number>; close: () => Promise<void> }> {
  const hits: Record<string, number> = {};
  const pages: Record<string, string> = {
    // Content outside any landmark: axe's "region" rule would flag it on every page of a
    // typical site. Scout leaves that one rule out, so this page must stay clean.
    '/': page('Home', '<p>Welcome.</p>', '<p>Last updated March 2026.</p>'),
    '/structure': page('Structure', `
      <h4>Skipped from h1 to h4</h4>
      <h2></h2>
      <p><a href="/about" tabindex="3">Jumps the tab order</a></p>
      <table><tr><th>Name</th><th></th></tr><tr><td>Clerk</td><td><a href="/about">Edit</a></td></tr></table>`),
    '/blip': page('Blip', '<p>Loads fine on the second try.</p>'),
    '/about': page('About', '<p>About the city.</p>'),
  };

  // /blip is "offline" for one second from its first request. The browser's own quick
  // retries of a reset connection all land inside that window; Scout's retry, after its
  // 3-second pause, lands after it.
  let blipDownUntil = 0;
  const server = http.createServer((req, res) => {
    const path = (req.url ?? '/').split('?')[0];
    hits[path] = (hits[path] ?? 0) + 1;
    if (path === '/blip' && !blipDownUntil) blipDownUntil = Date.now() + 1_000;
    if (path === '/down' || (path === '/blip' && Date.now() < blipDownUntil)) {
      req.socket.resetAndDestroy(); // TCP RST: the browser reports a reset connection
      return;
    }
    if (pages[path]) {
      res.writeHead(200, { 'content-type': 'text/html' });
      res.end(pages[path]);
    } else {
      res.writeHead(404, { 'content-type': 'text/html' });
      res.end('<!doctype html><html lang="en"><head><title>404 Not Found</title></head><body><h1>404 Not Found</h1></body></html>');
    }
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  return {
    origin: `http://127.0.0.1:${port}`,
    hits,
    close: () => new Promise<void>((resolve) => { server.closeAllConnections(); server.close(() => resolve()); }),
  };
}
