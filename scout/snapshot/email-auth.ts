import { promises as dnsPromises } from 'dns';
import { CheckResult, EmailAuthResult, Status } from './types';

/**
 * Email authentication checks from public DNS: SPF, DMARC, DKIM (common selectors) and MX.
 * Read-only lookups, the same ones every receiving mail server makes.
 */

/** The DNS calls the checks need. Injectable so tests can use fake records. */
export interface Resolver {
  resolveTxt(name: string): Promise<string[][]>;
  resolveMx(name: string): Promise<{ exchange: string; priority: number }[]>;
}

export const systemResolver: Resolver = {
  resolveTxt: (name) => dnsPromises.resolveTxt(name),
  resolveMx: (name) => dnsPromises.resolveMx(name),
};

/**
 * DKIM keys live at <selector>._domainkey.<domain>, and the selector isn't published
 * anywhere. These are the defaults of common providers. A provider that generates a random
 * or date-based selector (Amazon SES, Postmark) can't be found this way.
 */
export const DKIM_SELECTORS = [
  'google',                                     // Google Workspace
  'selector1', 'selector2',                     // Microsoft 365
  'zmail', 'zoho',                              // Zoho Mail
  'protonmail', 'protonmail2', 'protonmail3',   // Proton Mail
  'fm1', 'fm2', 'fm3',                          // Fastmail
  'sig1',                                       // iCloud+ custom domains
  'k1', 'k2', 'mandrill',                       // Mailchimp, Mandrill
  's1', 's2',                                   // SendGrid
  'mailjet',                                    // Mailjet
  'default', 'dkim', 'mail', 'smtp',            // generic hosting (cPanel and others)
];

/** SPF allows at most 10 DNS-querying terms; more is a permanent error (RFC 7208 §4.6.4). */
export const SPF_LOOKUP_LIMIT = 10;

const RANK: Record<Status, number> = { ok: 0, check: 1, fix: 2 };
export const worst = (...s: Status[]): Status => s.reduce((a, b) => (RANK[b] > RANK[a] ? b : a), 'ok');

/** TXT records come back split into chunks; a record is its chunks joined. */
async function txt(resolver: Resolver, name: string): Promise<string[]> {
  try {
    return (await resolver.resolveTxt(name)).map((chunks) => chunks.join(''));
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    if (code === 'ENODATA' || code === 'ENOTFOUND' || code === 'ENOTIMP' || code === 'EREFUSED') return [];
    throw e;
  }
}

const spfOf = (records: string[]) => records.filter((r) => /^v=spf1(\s|$)/i.test(r.trim()));

/**
 * Counts the DNS lookups an SPF record needs, following include: and redirect= the way
 * a receiving server does. Each include/redirect/a/mx/ptr/exists term costs one.
 * Returns Infinity on a loop: a domain that includes itself through the current chain.
 * The same domain included twice from different places (common when a web host's record
 * also includes Google) is not a loop: a receiving server evaluates and counts it twice.
 */
export async function countSpfLookups(resolver: Resolver, domain: string, chain = new Set<string>()): Promise<number> {
  const key = domain.toLowerCase();
  if (chain.has(key)) return Infinity;
  chain.add(key);
  try {
    return await countTerms(resolver, domain, chain);
  } finally {
    chain.delete(key);
  }
}

async function countTerms(resolver: Resolver, domain: string, chain: Set<string>): Promise<number> {
  const [record] = spfOf(await txt(resolver, domain));
  if (!record) return 0;
  let count = 0;
  for (const term of record.trim().split(/\s+/).slice(1)) {
    const t = term.replace(/^[+\-~?]/, '').toLowerCase();
    const include = /^include:(.+)$/.exec(t);
    const redirect = /^redirect=(.+)$/.exec(t);
    if (include || redirect) {
      count += 1 + await countSpfLookups(resolver, (include ?? redirect)![1], chain);
    } else if (/^(a|mx|ptr|exists)([:/]|$)/.test(t)) {
      count += 1;
    }
    if (count > SPF_LOOKUP_LIMIT * 3) break; // far past the limit already
  }
  return count;
}

async function checkSpf(resolver: Resolver, domain: string): Promise<EmailAuthResult['spf']> {
  const records = spfOf(await txt(resolver, domain));
  if (!records.length) {
    return { status: 'fix', summary: 'No SPF record',
      explanation: 'There is no SPF record listing which services may send email for your domain, so receiving servers can’t tell your real emails from fakes.' };
  }
  if (records.length > 1) {
    return { status: 'fix', summary: `${records.length} SPF records`, record: records.join(' | '),
      explanation: 'Your domain has more than one SPF record. Mail servers treat that as an error and ignore all of them. They need to be merged into one.' };
  }
  const record = records[0];
  const lookups = await countSpfLookups(resolver, domain);
  if (lookups > SPF_LOOKUP_LIMIT) {
    return { status: 'fix', summary: lookups === Infinity ? 'SPF include loop' : `${lookups} DNS lookups (limit 10)`, record, lookups: lookups === Infinity ? undefined : lookups,
      explanation: 'Your SPF record needs more DNS lookups than the limit of 10, so mail servers treat it as broken. Usually this means too many services were added over time.' };
  }
  const all = /(^|\s)([+\-~?]?)all(\s|$)/i.exec(record);
  const qualifier = all ? all[2] || '+' : undefined;
  if (qualifier === '+') {
    return { status: 'fix', summary: 'SPF allows anyone (+all)', record, lookups,
      explanation: 'Your SPF record says any server in the world may send as your domain, which defeats its purpose.' };
  }
  if (qualifier === undefined || qualifier === '?') {
    return { status: 'check', summary: qualifier ? 'SPF ends in ?all' : 'SPF has no "all" rule', record, lookups,
      explanation: 'Your SPF record lists your senders but doesn’t tell mail servers what to do with everyone else. Ending it with ~all or -all makes it effective.' };
  }
  return { status: 'ok', summary: `SPF valid (${lookups} lookup${lookups === 1 ? '' : 's'})`, record, lookups,
    explanation: 'Your SPF record is in place.' };
}

const dmarcTag = (record: string, tag: string) => new RegExp(`(?:^|;)\\s*${tag}\\s*=\\s*([^;]+)`, 'i').exec(record)?.[1].trim().toLowerCase();

async function checkDmarc(resolver: Resolver, domain: string): Promise<EmailAuthResult['dmarc']> {
  const records = (await txt(resolver, `_dmarc.${domain}`)).filter((r) => /^v=DMARC1(\s|;|$)/i.test(r.trim()));
  if (!records.length) {
    return { status: 'fix', summary: 'No DMARC record',
      explanation: 'No DMARC record found. Gmail and Outlook may send your quotes, invoices and booking emails to spam, and anyone can send email pretending to be you.' };
  }
  if (records.length > 1) {
    return { status: 'fix', summary: `${records.length} DMARC records`, record: records.join(' | '),
      explanation: 'Your domain has more than one DMARC record, so mail servers ignore DMARC entirely. Keep exactly one.' };
  }
  const record = records[0];
  const policy = dmarcTag(record, 'p');
  const pct = Number(dmarcTag(record, 'pct') ?? '100');
  if (policy === 'quarantine' || policy === 'reject') {
    if (pct < 100) {
      return { status: 'check', summary: `p=${policy}, pct=${pct}`, record, policy,
        explanation: `Your DMARC policy only applies to ${pct}% of failing email. Raising it to 100% finishes the job.` };
    }
    return { status: 'ok', summary: `p=${policy}`, record, policy,
      explanation: 'DMARC is set to block or quarantine email that fakes your domain.' };
  }
  if (policy === 'none') {
    return { status: 'check', summary: 'p=none (monitoring only)', record, policy,
      explanation: 'DMARC is set up but only monitors. Fake email using your domain is still delivered. Once your real senders pass, the policy can be tightened.' };
  }
  return { status: 'fix', summary: 'DMARC policy missing or invalid', record, policy,
    explanation: 'Your DMARC record has no valid policy (p=none, quarantine or reject), so mail servers ignore it.' };
}

/** A usable DKIM key record: has a public key. An empty "p=" means the key was revoked. */
export function hasDkimKey(record: string): boolean {
  const p = /(?:^|;)\s*p\s*=\s*([^;]*)/i.exec(record);
  return !!p && p[1].replace(/\s+/g, '').length > 0;
}

async function checkDkim(resolver: Resolver, domain: string, selectors: string[]): Promise<EmailAuthResult['dkim']> {
  const found: string[] = [];
  for (const selector of selectors) {
    const records = await txt(resolver, `${selector}._domainkey.${domain}`);
    if (records.some(hasDkimKey)) found.push(selector);
  }
  // A wildcard record answers for every name, so "found" would mean nothing. Probe a name
  // no provider uses: if that has a key too, the per-selector results can't be trusted.
  if (found.length && (await txt(resolver, `lg-probe-${Date.now().toString(36)}._domainkey.${domain}`)).some(hasDkimKey)) {
    return { status: 'check', summary: 'DKIM answers for any name (wildcard record)', selectorsFound: [], selectorsTried: selectors,
      explanation: 'Your domain answers DKIM lookups for any name, so it can’t be confirmed from outside which key your email is really signed with. Your email provider’s admin page will say.' };
  }
  if (found.length) {
    return { status: 'ok', summary: `Found (${found.join(', ')})`, selectorsFound: found, selectorsTried: selectors,
      explanation: 'A DKIM signing key is published, so your email can be signed.' };
  }
  // Not "missing": the selector isn't public, so a custom one can't be found from outside.
  return { status: 'check', summary: 'Not found on common selectors', selectorsFound: [], selectorsTried: selectors,
    explanation: 'No DKIM key was found under the names the common email providers use. It may be set up under a custom name; your email provider’s admin page will say.' };
}

async function checkMx(resolver: Resolver, domain: string): Promise<EmailAuthResult['mx']> {
  let hosts: string[] = [];
  try {
    hosts = (await resolver.resolveMx(domain)).sort((a, b) => a.priority - b.priority).map((m) => m.exchange.toLowerCase());
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    if (code !== 'ENODATA' && code !== 'ENOTFOUND') throw e;
  }
  // "0 ." (RFC 7505 null MX) says on purpose that the domain accepts no email.
  const nullMx = hosts.length > 0 && hosts.every((h) => h === '' || h === '.');
  hosts = hosts.filter((h) => h && h !== '.');
  if (nullMx) {
    return { status: 'fix', summary: 'Null MX: set to accept no email', hosts,
      explanation: 'Your domain is set to refuse all incoming email, so customers who reply to you or write to your address will get a bounce.' };
  }
  if (!hosts.length) {
    return { status: 'fix', summary: 'No MX record', hosts,
      explanation: 'Your domain has no mail server (MX) record, so email sent to your address may not arrive at all.' };
  }
  return { status: 'ok', summary: `${hosts.length} mail server${hosts.length === 1 ? '' : 's'}`, hosts,
    explanation: 'Your domain can receive email.' };
}

/** The domain email comes from: the site's host without a leading "www.". */
export function emailDomainOf(url: string): string {
  return new URL(url).hostname.toLowerCase().replace(/^www\./, '');
}

export async function checkEmailAuth(domain: string, resolver: Resolver = systemResolver, selectors = DKIM_SELECTORS): Promise<EmailAuthResult> {
  const [spf, dmarc, dkim, mx] = await Promise.all([
    checkSpf(resolver, domain),
    checkDmarc(resolver, domain),
    checkDkim(resolver, domain, selectors),
    checkMx(resolver, domain),
  ]);
  return { domain, spf, dmarc, dkim, mx, overall: worst(spf.status, dmarc.status, dkim.status, mx.status) };
}

/** The single plain-English sentence for the report row: the most urgent problems first. */
export function emailAuthExplanation(r: EmailAuthResult): string {
  const parts = [r.dmarc, r.spf, r.mx, r.dkim].filter((c) => c.status !== 'ok') as CheckResult[];
  parts.sort((a, b) => RANK[b.status] - RANK[a.status]);
  return parts.length ? parts.map((p) => p.explanation).join(' ') : 'SPF, DKIM and DMARC are all in place, which helps your email reach the inbox.';
}
