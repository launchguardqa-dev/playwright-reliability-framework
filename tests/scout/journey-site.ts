import * as http from 'http';
import { AddressInfo } from 'net';

/**
 * A small-business site for journey tests: a homepage with a "Get a quote" link and a phone
 * link, a quote form that POSTs to /thanks, and a thank-you page. Every request is logged,
 * and every form submission is kept, so tests can check exactly what reached the server.
 */

export interface JourneySiteOptions {
  /** The homepage link text (change it to simulate a site redesign). */
  quoteLinkText?: string;
  /** The homepage throws an uncaught JavaScript error. */
  throwOnHome?: boolean;
}

export interface JourneySite {
  origin: string;
  requests: { method: string; path: string }[];
  submissions: Record<string, string>[];
  close: () => Promise<void>;
}

const page = (title: string, body: string) =>
  `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>${title}</title></head>`
  + `<body><main><h1>${title}</h1>${body}</main></body></html>`;

export async function startJourneySite(options: JourneySiteOptions = {}): Promise<JourneySite> {
  const requests: JourneySite['requests'] = [];
  const submissions: JourneySite['submissions'] = [];
  const home = page('Acme Plumbing', `
    <p>Call us: <a href="tel:+16195550100">(619) 555-0100</a></p>
    <a href="/quote">${options.quoteLinkText ?? 'Get a quote'}</a>
    ${options.throwOnHome ? '<script>setTimeout(function () { undefinedFunction(); }, 0);</script>' : ''}`);
  const quote = page('Request a quote', `
    <form action="/thanks" method="POST">
      <label for="n">Your name</label><input id="n" name="name" required>
      <label for="e">Email</label><input id="e" name="email" type="email" required>
      <label for="s">Service</label>
      <select id="s" name="service"><option>Repair</option><option>Water heater</option></select>
      <label for="m">Message</label><textarea id="m" name="message"></textarea>
      <button type="submit">Send request</button>
    </form>`);
  const thanks = page('Thanks', '<p>Thanks, we’ll be in touch within one business day.</p>');

  const server = http.createServer((req, res) => {
    const path = (req.url ?? '/').split('?')[0];
    requests.push({ method: req.method ?? 'GET', path });
    const send = (status: number, html: string) => {
      res.writeHead(status, { 'content-type': 'text/html' });
      res.end(html);
    };
    if (req.method === 'POST' && path === '/thanks') {
      let body = '';
      req.on('data', (c) => { body += c; });
      req.on('end', () => {
        submissions.push(Object.fromEntries(new URLSearchParams(body)));
        send(200, thanks);
      });
      return;
    }
    if (path === '/') send(200, home);
    else if (path === '/quote') send(200, quote);
    else if (path === '/thanks') send(200, thanks);
    else if (path === '/favicon.ico') send(204, '');
    else send(404, page('Not found', '<p>Nothing here.</p>'));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  return {
    origin: `http://127.0.0.1:${port}`,
    requests,
    submissions,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}
