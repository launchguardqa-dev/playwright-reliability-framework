import { test, expect, Browser } from '@playwright/test';
import * as fs from 'fs';
import * as http from 'http';
import * as path from 'path';
import { execFileSync } from 'child_process';
import { AddressInfo } from 'net';
import { PDFDocument } from 'pdf-lib';
import { checkEmailAuth, countSpfLookups, emailDomainOf, hasDkimKey, Resolver } from '../../scout/snapshot/email-auth';
import { gradeSsl } from '../../scout/snapshot/ssl';
import { bottomLine, quickWins, renderSnapshotHtml } from '../../scout/snapshot/report';
import { loadPreparer, runSnapshot } from '../../scout/snapshot/run';
import { SnapshotResult, SslResult } from '../../scout/snapshot/types';

/**
 * Lead-Path Snapshot, step 1: email authentication (SPF, DKIM, DMARC, MX) and the SSL
 * certificate, written up in the sales-kit one-page layout. Passive only.
 */

/** Fake DNS: TXT records by name (each string one record), MX hosts by domain. */
function fakeDns(txt: Record<string, string[]>, mx: Record<string, string[]> = {}): Resolver {
  const notFound = () => Object.assign(new Error('not found'), { code: 'ENOTFOUND' });
  return {
    resolveTxt: async (name) => {
      const wildcard = Object.keys(txt).find((k) => k.startsWith('*.') && name.endsWith(k.slice(1)));
      const records = txt[name] ?? (wildcard ? txt[wildcard] : undefined);
      if (!records) throw notFound();
      return records.map((r) => [r]);
    },
    resolveMx: async (name) => {
      if (!mx[name]) throw notFound();
      return mx[name].map((exchange, i) => ({ exchange, priority: (i + 1) * 10 }));
    },
  };
}

const GOOD: Record<string, string[]> = {
  'shop.com': ['v=spf1 include:_spf.google.com ~all', 'google-site-verification=abc'],
  '_spf.google.com': ['v=spf1 include:_netblocks.google.com ~all'],
  '_netblocks.google.com': ['v=spf1 ip4:35.190.247.0/24 ~all'],
  '_dmarc.shop.com': ['v=DMARC1; p=quarantine; rua=mailto:d@shop.com'],
  'google._domainkey.shop.com': ['v=DKIM1; k=rsa; p=MIIBIjANBgkqhkiG9w0BAQEFAAOCAQ8AMIIBCgKCAQEA'],
};
const GOOD_MX = { 'shop.com': ['aspmx.l.google.com', 'alt1.aspmx.l.google.com'] };

test.describe('Snapshot: email authentication from DNS', () => {
  test('a well-configured domain passes every check', async () => {
    const r = await checkEmailAuth('shop.com', fakeDns(GOOD, GOOD_MX));
    expect([r.spf.status, r.dkim.status, r.dmarc.status, r.mx.status, r.overall]).toEqual(['ok', 'ok', 'ok', 'ok', 'ok']);
    expect(r.spf.lookups).toBe(2);
    expect(r.dkim.selectorsFound).toEqual(['google']);
    expect(r.mx.hosts).toEqual(['aspmx.l.google.com', 'alt1.aspmx.l.google.com']);
  });

  test('no DMARC is a Fix; p=none is a Check; quarantine/reject at 100% pass', async () => {
    const dmarc = async (record?: string) =>
      (await checkEmailAuth('shop.com', fakeDns({ ...GOOD, '_dmarc.shop.com': record ? [record] : [] }, GOOD_MX))).dmarc;
    expect((await dmarc()).status).toBe('fix');
    expect((await dmarc('v=DMARC1; p=none; rua=mailto:x@shop.com')).status).toBe('check');
    expect((await dmarc('v=DMARC1; p=reject')).status).toBe('ok');
    expect((await dmarc('v=DMARC1; p=quarantine; pct=25')).status).toBe('check');
    expect((await dmarc('v=DMARC1; rua=mailto:x@shop.com')).status, 'no policy at all').toBe('fix');
    const two = await checkEmailAuth('shop.com', fakeDns({ ...GOOD, '_dmarc.shop.com': ['v=DMARC1; p=reject', 'v=DMARC1; p=none'] }, GOOD_MX));
    expect(two.dmarc.status, 'two records: receivers ignore DMARC').toBe('fix');
  });

  test('SPF: missing, duplicated, too many lookups, a loop, or +all are Fix; no "all" is a Check', async () => {
    const spf = async (records: Record<string, string[]>) =>
      (await checkEmailAuth('shop.com', fakeDns({ ...GOOD, ...records }, GOOD_MX))).spf;
    expect((await spf({ 'shop.com': ['google-site-verification=abc'] })).status).toBe('fix');
    expect((await spf({ 'shop.com': ['v=spf1 -all', 'v=spf1 include:x.com -all'] })).summary).toBe('2 SPF records');
    expect((await spf({ 'shop.com': ['v=spf1 +all'] })).status).toBe('fix');
    expect((await spf({ 'shop.com': ['v=spf1 a mx'] })).status).toBe('check');
    expect((await spf({ 'shop.com': ['v=spf1 a mx ?all'] })).status).toBe('check');

    // 11 lookups: a, mx, and 9 includes (each with an empty record).
    const many: Record<string, string[]> = { 'shop.com': [`v=spf1 a mx ${Array.from({ length: 9 }, (_, i) => `include:s${i}.net`).join(' ')} ~all`] };
    for (let i = 0; i < 9; i++) many[`s${i}.net`] = ['v=spf1 ip4:1.2.3.4 ~all'];
    const over = await spf(many);
    expect([over.status, over.lookups]).toEqual(['fix', 11]);

    const loop = await spf({ 'shop.com': ['v=spf1 include:a.net ~all'], 'a.net': ['v=spf1 include:shop.com ~all'] });
    expect([loop.status, loop.summary]).toEqual(['fix', 'SPF include loop']);
  });

  test('counts nested includes and redirect the way a receiving server does', async () => {
    const dns = fakeDns({
      'shop.com': ['v=spf1 include:a.net redirect=b.net'],
      'a.net': ['v=spf1 include:c.net mx ~all'],
      'b.net': ['v=spf1 exists:%{i}.x.b.net ptr -all'],
      'c.net': ['v=spf1 ip4:1.1.1.1 -all'],
    });
    // include:a.net(1) + [include:c.net(1) + mx(1)] + redirect=b.net(1) + [exists(1) + ptr(1)]
    expect(await countSpfLookups(dns, 'shop.com')).toBe(6);
  });

  test('the same domain included twice is a duplicate, not a loop, and both count', async () => {
    // Found on a real domain: _spf.google.com directly and again through the web host's record.
    const dns = fakeDns({
      'shop.com': ['v=spf1 include:host.net include:_spf.google.com ~all'],
      'host.net': ['v=spf1 include:_spf.google.com -all'],
      '_spf.google.com': ['v=spf1 ip4:74.125.0.0/16 ~all'],
    });
    // include:host.net(1) + [include:_spf.google.com(1)] + include:_spf.google.com(1)
    expect(await countSpfLookups(dns, 'shop.com')).toBe(3);

    // The same shape past the limit is reported as too many lookups, never as a loop.
    const deep: Record<string, string[]> = {
      ...GOOD,
      'shop.com': ['v=spf1 a mx include:host.net include:_spf.google.com ~all'],
      'host.net': [`v=spf1 include:_spf.google.com ${Array.from({ length: 6 }, (_, i) => `include:h${i}.net`).join(' ')} -all`],
    };
    for (let i = 0; i < 6; i++) deep[`h${i}.net`] = ['v=spf1 ip4:1.2.3.4 ~all'];
    const r = await checkEmailAuth('shop.com', fakeDns(deep, GOOD_MX));
    expect([r.spf.status, r.spf.summary, r.spf.lookups]).toEqual(['fix', '13 DNS lookups (limit 10)', 13]);
  });

  test('DKIM not found is a Check worded as "not found on common selectors", never "missing"', async () => {
    const r = await checkEmailAuth('shop.com', fakeDns({ ...GOOD, 'google._domainkey.shop.com': [] }, GOOD_MX));
    expect(r.dkim.status).toBe('check');
    expect(r.dkim.summary).toBe('Not found on common selectors');
    expect(r.dkim.selectorsTried).toEqual(expect.arrayContaining(['google', 'selector1', 'selector2', 'k1', 's1', 'default']));
  });

  test('finds the default DKIM selectors of Zoho, Proton, Fastmail and iCloud', async () => {
    // Found on a real Zoho domain: the key is at "zmail", which Scout didn't try.
    const zoho = fakeDns({
      'shop.com': ['v=spf1 include:zohomail.com ~all'],
      'zohomail.com': ['v=spf1 ip4:136.143.188.0/24 ~all'],
      '_dmarc.shop.com': ['v=DMARC1; p=quarantine'],
      'zmail._domainkey.shop.com': ['v=DKIM1; k=rsa; p=MIGfMA0GCSqGSIb3DQEBAQUAA4GNADCBiQKBgQCq'],
    }, { 'shop.com': ['mx.zoho.com', 'mx2.zoho.com', 'mx3.zoho.com'] });
    const r = await checkEmailAuth('shop.com', zoho);
    expect([r.dkim.status, r.dkim.selectorsFound]).toEqual(['ok', ['zmail']]);
    expect(r.overall).toBe('ok');

    for (const selector of ['protonmail', 'fm2', 'sig1']) {
      const found = await checkEmailAuth('shop.com', fakeDns({
        ...GOOD, 'google._domainkey.shop.com': [], [`${selector}._domainkey.shop.com`]: ['v=DKIM1; k=rsa; p=MIIB'],
      }, GOOD_MX));
      expect(found.dkim.selectorsFound, selector).toEqual([selector]);
    }
  });

  test('a revoked DKIM key (empty p=) does not count; a wildcard answering every name is flagged', async () => {
    expect(hasDkimKey('v=DKIM1; p=')).toBe(false);
    expect(hasDkimKey('v=DKIM1; k=rsa; p=MIIB')).toBe(true);
    // Found live on example.com: "v=DKIM1; p=" for every selector, through a wildcard.
    const revoked = await checkEmailAuth('shop.com', fakeDns({ ...GOOD, 'google._domainkey.shop.com': [], '*._domainkey.shop.com': ['v=DKIM1; p='] }, GOOD_MX));
    expect([revoked.dkim.status, revoked.dkim.summary]).toEqual(['check', 'Not found on common selectors']);
    const wildcard = await checkEmailAuth('shop.com', fakeDns({ ...GOOD, '*._domainkey.shop.com': ['v=DKIM1; p=MIIB'] }, GOOD_MX));
    expect(wildcard.dkim.status).toBe('check');
    expect(wildcard.dkim.summary).toMatch(/wildcard/);
  });

  test('MX: none, or a null MX that refuses all email, is a Fix', async () => {
    expect((await checkEmailAuth('shop.com', fakeDns(GOOD, {}))).mx.status).toBe('fix');
    const nullMx = await checkEmailAuth('shop.com', fakeDns(GOOD, { 'shop.com': [''] }));
    expect([nullMx.mx.status, nullMx.mx.summary]).toEqual(['fix', 'Null MX: set to accept no email']);
  });

  test('checks the email domain, not the www host', () => {
    expect(emailDomainOf('https://www.ExamplePlumbing.com/contact')).toBe('exampleplumbing.com');
    expect(emailDomainOf('https://book.salon.co')).toBe('book.salon.co');
  });
});

test.describe('Snapshot: security certificate', () => {
  const now = new Date('2026-12-01T00:00:00Z');
  const inDays = (d: number) => new Date(now.getTime() + d * 86_400_000);

  test('valid with time left is OK; under 14 days is a Check', () => {
    expect(gradeSsl({ host: 'shop.com', connected: true, authorized: true, issuer: "Let's Encrypt", validTo: inDays(60) }, now))
      .toMatchObject({ status: 'ok', daysLeft: 60, issuer: "Let's Encrypt" });
    expect(gradeSsl({ host: 'shop.com', connected: true, authorized: true, validTo: inDays(9) }, now))
      .toMatchObject({ status: 'check', summary: 'Expires in 9 days' });
  });

  test('expired, wrong host, untrusted or no HTTPS at all is a Fix', () => {
    expect(gradeSsl({ host: 'shop.com', connected: true, authorized: false, error: 'CERT_HAS_EXPIRED', validTo: inDays(-3) }, now))
      .toMatchObject({ status: 'fix', summary: 'Expired 3 days ago' });
    expect(gradeSsl({ host: 'shop.com', connected: true, authorized: false, error: 'ERR_TLS_CERT_ALTNAME_INVALID', validTo: inDays(90) }, now).explanation)
      .toMatch(/different web address/);
    expect(gradeSsl({ host: 'shop.com', connected: true, authorized: false, error: 'DEPTH_ZERO_SELF_SIGNED_CERT', validTo: inDays(90) }, now).explanation)
      .toMatch(/trusted authority/);
    expect(gradeSsl({ host: 'shop.com', connected: false }, now)).toMatchObject({ status: 'fix', summary: 'No HTTPS' });
  });
});

/** A snapshot result built from fake DNS + a graded certificate. */
async function sample(dns: Record<string, string[]>, ssl: SslResult, businessName = 'Example Plumbing Co.'): Promise<SnapshotResult> {
  return {
    target: 'https://www.shop.com/', businessName, checkedAt: '2026-12-01T17:00:00Z', durationMs: 900,
    emailAuth: await checkEmailAuth('shop.com', fakeDns(dns, GOOD_MX)),
    ssl,
    activity: ['public DNS records', 'a standard security-certificate check'],
  };
}
const OK_SSL: SslResult = { host: 'www.shop.com', status: 'ok', summary: 'Valid, 60 days left', explanation: 'Valid and up to date.', daysLeft: 60 };

test.describe('Snapshot: the one-page report', () => {
  test('bottom line leads with the spam-folder risk when email authentication needs fixing', async () => {
    const r = await sample({ ...GOOD, '_dmarc.shop.com': [] }, OK_SSL);
    expect(bottomLine(r)).toContain('<b>Bottom line:</b> <b>Your emails are likely landing in customers’ spam folders</b>');
    expect(quickWins(r)[0]).toContain('Add a DMARC record');
    const html = renderSnapshotHtml(r);
    expect(html).toContain('<span class="pill fail">Fix</span>');
    expect(html).toContain('See it for yourself');
    expect(html).toContain('No DMARC record found. Gmail and Outlook may send your quotes');
  });

  test('a healthy domain gets a clean bottom line, no spam test and no quick wins', async () => {
    const r = await sample(GOOD, OK_SSL);
    expect(bottomLine(r)).toContain('Everything I checked looks healthy');
    const html = renderSnapshotHtml(r);
    expect(html).not.toContain('See it for yourself');
    expect(html).not.toContain('Quick wins');
  });

  test('footer states only public information was used, no forms submitted, not legal advice', async () => {
    const html = renderSnapshotHtml(await sample(GOOD, OK_SSL));
    expect(html).toContain('using only public information (public DNS records, a standard security-certificate check)');
    expect(html).toContain('No forms were submitted and no security testing was done');
    expect(html).toContain('not legal advice');
  });

  test('contact details come only from the preparer config; business names are escaped', async () => {
    const r = await sample(GOOD, OK_SSL, 'Joe’s <Plumbing> & Sons');
    const anonymous = renderSnapshotHtml(r);
    expect(anonymous).toContain('Prepared with LaunchGuard Scout');
    expect(anonymous).toContain('Joe’s &lt;Plumbing&gt; &amp; Sons');
    expect(anonymous).not.toContain('<Plumbing>');
    const signed = renderSnapshotHtml(r, { name: 'Pat Example', phone: '(555) 555-0100', email: 'pat@example.com' });
    expect(signed).toContain('Prepared by Pat Example<br>(555) 555-0100 · pat@example.com');
  });

  test('the sales copy never hardcodes anyone’s contact details', () => {
    const source = fs.readFileSync(path.join(__dirname, '../../scout/snapshot/report.ts'), 'utf8');
    expect(source).not.toMatch(/\(\d{3}\) \d{3}-\d{4}/);
    expect(source).not.toMatch(/@gmail\.com/i);
  });
});

test.describe('Snapshot: running it', () => {
  /** Runs a snapshot of a local site that counts every request it receives. */
  async function snapshotLocalSite(outDir: string, pdf: boolean, browser?: Browser) {
    let requests = 0;
    const server = http.createServer((_, res) => { requests++; res.end('hi'); });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address() as AddressInfo;
    try {
      const run = await runSnapshot({
        url: `http://127.0.0.1:${port}/`,
        outDir,
        businessName: 'Example Plumbing Co.',
        resolver: fakeDns({ '127.0.0.1': [] }),
        ssl: async (host) => ({ ...OK_SSL, host }),
        pdf,
      }, browser);
      return { ...run, requests };
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  }

  test('writes JSON and HTML, and sends no request to the website', async ({}, testInfo) => {
    const { result, files, requests } = await snapshotLocalSite(testInfo.outputPath('snap'), false);
    expect(requests, 'passive: the snapshot never loads the site').toBe(0);
    expect(result.emailAuth.overall).toBe('fix');
    expect(JSON.parse(fs.readFileSync(files.json, 'utf8')).businessName).toBe('Example Plumbing Co.');
    expect(fs.readFileSync(files.html, 'utf8')).toContain('Lead-Path Snapshot: Example Plumbing Co.');
    expect(files.pdf).toBeUndefined();
  });

  // Only Chromium can print PDFs: the Firefox and WebKit projects leave @chromium-only out
  // (see playwright.config.ts), since CI's Firefox job installs Firefox alone.
  test('the PDF fits on one page, and rendering it sends no request to the website @chromium-only', async ({ browser }, testInfo) => {
    const { files, requests } = await snapshotLocalSite(testInfo.outputPath('snap-pdf'), true, browser);
    expect(requests).toBe(0);
    const pdf = await PDFDocument.load(fs.readFileSync(files.pdf!));
    expect(pdf.getPageCount(), 'fits on one page').toBe(1);
  });

  test('reads the preparer from a local config, which git ignores', async ({}, testInfo) => {
    const file = testInfo.outputPath('launchguard.config.json');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify({ preparer: { name: 'Pat Example', email: 'pat@example.com' } }));
    expect(loadPreparer(file)).toEqual({ name: 'Pat Example', email: 'pat@example.com' });
    expect(() => loadPreparer(testInfo.outputPath('missing.json')), 'an explicit --config must exist').toThrow(/not found/);

    const saved = { ...process.env };
    process.env.LAUNCHGUARD_CONFIG = testInfo.outputPath('not-set-up-yet.json');
    try {
      expect(loadPreparer(), 'no config yet: neutral header').toBeUndefined();
    } finally {
      process.env = saved;
    }

    // git check-ignore exits 0 only when the path is ignored.
    expect(() => execFileSync('git', ['check-ignore', '-q', 'launchguard.config.json'])).not.toThrow();
  });
});
