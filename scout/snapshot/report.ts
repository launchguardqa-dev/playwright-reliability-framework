import { esc } from '../report';
import { emailAuthExplanation } from './email-auth';
import { CheckResult, Preparer, SnapshotResult, Status } from './types';

/**
 * The one-page Lead-Path Snapshot, in the LaunchGuard sales-kit layout (US Letter, prints
 * to a single page). Written for a business owner: plain English, no jargon in the table.
 */

const PILL: Record<Status, string> = {
  ok: '<span class="pill pass">OK</span>',
  check: '<span class="pill warn">Check</span>',
  fix: '<span class="pill fail">Fix</span>',
};

// The sales-kit stylesheet (lg.css), inlined so the report is one self-contained file.
const STYLES = `
@page { size: Letter; margin: 0.5in 0.6in; }
:root { --ink:#1f2933; --muted:#52606d; --brand:#0b5cad; --line:#d9e2ec; --soft:#f3f7fb; --pass:#e6f4ea; --passink:#1e7b34; --warn:#fff4e0; --warnink:#9a5b00; --fail:#fdecea; --failink:#b3261e; }
* { box-sizing: border-box; }
body { font-family: "Segoe UI", Arial, sans-serif; color: var(--ink); font-size: 10pt; line-height: 1.38; margin: 0; background:#fff; }
header { display:flex; justify-content:space-between; align-items:flex-end; border-bottom: 3px solid var(--brand); padding-bottom: 6px; margin-bottom: 10px; }
.brand { font-weight: 700; font-size: 15pt; color: var(--brand); letter-spacing: .02em; }
.brand small { display:block; font-size: 8.5pt; color: var(--muted); font-weight: 400; letter-spacing: 0; }
.meta { text-align:right; font-size: 8.8pt; color: var(--muted); }
h1 { font-size: 16pt; margin: 4px 0 2px; }
h2 { font-size: 11pt; color: var(--brand); margin: 12px 0 5px; text-transform: uppercase; letter-spacing: .04em; break-after: avoid; }
p { margin: 0 0 6px; }
ul, ol { margin: 0 0 6px 18px; padding: 0; }
li { margin-bottom: 3px; }
table { width:100%; border-collapse: collapse; margin: 4px 0 8px; font-size: 9.4pt; break-inside: avoid; }
th, td { border: 1px solid var(--line); padding: 5px 7px; text-align:left; vertical-align: top; }
th { background: var(--soft); }
.pill { display:inline-block; padding: 1px 8px; border-radius: 10px; font-weight: 700; font-size: 8.6pt; }
.pass { background: var(--pass); color: var(--passink); }
.warn { background: var(--warn); color: var(--warnink); }
.fail { background: var(--fail); color: var(--failink); }
.box { background: var(--soft); border-left: 4px solid var(--brand); padding: 7px 10px; margin: 8px 0; break-inside: avoid; }
.note { color: var(--muted); font-size: 8.4pt; }
.detail td, .detail th { font-size: 8.6pt; padding: 3px 6px; }
.mono { font-family: Consolas, monospace; font-size: 8pt; word-break: break-all; color: var(--muted); }
footer { margin-top: 12px; border-top: 1px solid var(--line); padding-top: 5px; font-size: 8.2pt; color: var(--muted); }
`;

interface Row { key: 'email' | 'ssl'; check: string; status: Status; meaning: string }

function rows(r: SnapshotResult): Row[] {
  return [
    { key: 'email', check: '<b>Email authentication</b> (SPF, DKIM, DMARC)', status: r.emailAuth.overall, meaning: emailAuthExplanation(r.emailAuth) },
    { key: 'ssl', check: '<b>Security certificate</b> (the padlock)', status: r.ssl.status, meaning: r.ssl.explanation },
  ];
}

/** The headline for each problem, used in the bottom-line box. */
const HEADLINE: Record<Row['key'], Record<'check' | 'fix', string>> = {
  email: {
    fix: '<b>your emails are likely landing in customers’ spam folders</b>',
    check: 'your email setup is only partly protected against spam filtering and impersonation',
  },
  ssl: {
    fix: '<b>visitors are shown a security warning instead of your site</b>',
    check: 'your security certificate expires soon',
  },
};

export function bottomLine(r: SnapshotResult): string {
  const problems = rows(r).filter((x) => x.status !== 'ok')
    .sort((a, b) => (a.status === b.status ? 0 : a.status === 'fix' ? -1 : 1));
  if (!problems.length) return '<b>Bottom line:</b> Everything I checked looks healthy. Nice work.';
  const lines = problems.map((p) => HEADLINE[p.key][p.status as 'check' | 'fix']);
  const joined = lines.length === 1 ? lines[0] : `${lines.slice(0, -1).join(', ')}, and ${lines[lines.length - 1]}`;
  const quick = problems.length === 1 ? 'It’s usually a quick fix.' : 'These are usually quick fixes.';
  // Capitalize the first letter, which may sit just inside a <b> tag.
  const sentence = joined.replace(/^((?:<[^>]+>)*)([a-z])/, (_, tags: string, c: string) => tags + c.toUpperCase());
  return `<b>Bottom line:</b> ${sentence}. ${quick}`;
}

/** Concrete next steps, most urgent first. */
export function quickWins(r: SnapshotResult): string[] {
  const out: string[] = [];
  const { spf, dmarc, dkim, mx } = r.emailAuth;
  const is = (c: CheckResult, s: Status) => c.status === s;
  if (is(mx, 'fix')) out.push('<b>Add MX records</b> so email to your domain reaches your inbox.');
  if (is(spf, 'fix')) out.push(spf.summary === 'No SPF record'
    ? '<b>Add an SPF record</b> listing every service that sends email for you (your mailbox provider, invoicing, booking tools).'
    : '<b>Repair your SPF record</b> (one record, under 10 lookups) so mail servers stop treating it as broken.');
  if (is(dmarc, 'fix')) out.push('<b>Add a DMARC record</b> to your domain, starting in monitoring mode, then tighten it. (About 1 hour, including setup of your other sending tools.)');
  if (is(spf, 'check')) out.push('<b>Finish your SPF record</b> with “~all” so it tells mail servers to distrust unlisted senders.');
  if (is(dkim, 'check')) out.push('<b>Turn on DKIM signing</b> in your email provider’s admin settings (or confirm it’s on under a custom name).');
  if (is(dmarc, 'check')) out.push('<b>Tighten DMARC</b> to “quarantine” once your real senders pass, so fake email stops reaching customers.');
  if (r.ssl.status !== 'ok') out.push(r.ssl.status === 'fix'
    ? '<b>Fix the security certificate</b> with your web host. Most hosts include free, auto-renewing certificates.'
    : '<b>Make sure the certificate renews automatically</b> (ask your web host) before it expires.');
  return out;
}

function detailTable(r: SnapshotResult): string {
  const e = r.emailAuth;
  const line = (name: string, c: CheckResult, record?: string) =>
    `<tr><td>${name}</td><td>${PILL[c.status]}</td><td>${esc(c.summary)}${record ? `<div class="mono">${esc(record)}</div>` : ''}</td></tr>`;
  return `<table class="detail">
    <tr><th style="width:18%">Record</th><th style="width:10%">Result</th><th>Found for ${esc(e.domain)}</th></tr>
    ${line('SPF', e.spf, e.spf.record)}
    ${line('DKIM', e.dkim)}
    ${line('DMARC', e.dmarc, e.dmarc.record)}
    ${line('MX (mail server)', e.mx, e.mx.hosts.join(', ') || undefined)}
  </table>`;
}

export function renderSnapshotHtml(r: SnapshotResult, preparer?: Preparer): string {
  const date = new Date(r.checkedAt).toLocaleDateString('en-US', { year: 'numeric', month: 'long', day: 'numeric' });
  const host = new URL(r.target).hostname;
  const contact = [preparer?.phone, preparer?.email].filter(Boolean).map((s) => esc(s!)).join(' · ');
  const meta = preparer
    ? `Prepared by ${esc(preparer.name)}${contact ? `<br>${contact}` : ''}`
    : 'Prepared with LaunchGuard Scout';
  const wins = quickWins(r);
  const table = rows(r).map((x) => `<tr><td>${x.check}</td><td>${PILL[x.status]}</td><td>${esc(x.meaning)}</td></tr>`).join('');

  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><title>Lead-Path Snapshot: ${esc(r.businessName)}</title><style>${STYLES}</style></head>
<body>
<header>
  <div class="brand">LaunchGuard<small>${esc(preparer?.tagline ?? 'Website & email health checks for local businesses')}</small></div>
  <div class="meta">${meta}</div>
</header>

<h1>Lead-Path Snapshot: ${esc(r.businessName)}</h1>
<p class="note">Website checked: ${esc(host)} · Date: ${esc(date)} · Free · No obligation</p>

<div class="box">${bottomLine(r)}</div>

<h2>What I checked</h2>
<table>
  <tr><th style="width:30%">Check</th><th style="width:12%">Result</th><th>What it means for you</th></tr>
  ${table}
</table>
${detailTable(r)}

${r.emailAuth.overall !== 'ok' ? `<h2>See it for yourself (30 seconds)</h2>
<ol>
  <li>Send an email from your business address to a personal Gmail account.</li>
  <li>Check the Gmail <b>Spam</b> folder. If it’s there, your customers are seeing the same thing.</li>
</ol>` : ''}

${wins.length ? `<h2>Quick wins</h2>
<ul>${wins.map((w) => `<li>${w}</li>`).join('')}</ul>` : ''}

<h2>Want me to keep an eye on it?</h2>
<p>For a small monthly fee, I test your contact form and booking page every day, watch your email authentication, and alert you the same day something breaks. You get a one-page report each month.</p>

<footer>How this snapshot was made: using only public information (${esc(r.activity.join(', '))}). No forms were submitted and no security testing was done. I use AI tools to help run checks and draft reports, and I review everything personally. This is a technical review, not legal advice.</footer>
</body></html>`;
}
