import * as fs from 'fs';
import * as path from 'path';
import { Browser, chromium } from '@playwright/test';
import { checkEmailAuth, emailDomainOf, Resolver, systemResolver } from './email-auth';
import { renderSnapshotHtml } from './report';
import { checkSsl } from './ssl';
import { Preparer, SnapshotResult, SslResult } from './types';

/**
 * Runs a Lead-Path Snapshot. PASSIVE ONLY: this version makes public DNS lookups and one
 * TLS handshake, and sends no HTTP request to the site at all. The checks that will load
 * pages (forms, booking widgets, links, screenshots) come in later steps, and none of them
 * submit anything.
 */

export interface SnapshotOptions {
  url: string;
  outDir: string;
  businessName?: string;
  preparer?: Preparer;
  /** Test seams: fake DNS and TLS. */
  resolver?: Resolver;
  ssl?: (host: string) => Promise<SslResult>;
  /** Write the PDF too (default true). */
  pdf?: boolean;
  log?: (m: string) => void;
}

export interface SnapshotFiles { json: string; html: string; pdf?: string }

export async function runSnapshot(options: SnapshotOptions, existingBrowser?: Browser): Promise<{ result: SnapshotResult; files: SnapshotFiles }> {
  const log = options.log ?? (() => {});
  const started = Date.now();
  const url = new URL(options.url);
  const domain = emailDomainOf(url.toString());

  log(`Email authentication (DNS) for ${domain}`);
  const emailAuth = await checkEmailAuth(domain, options.resolver ?? systemResolver);
  log(`Security certificate for ${url.hostname}`);
  const ssl = await (options.ssl ?? checkSsl)(url.hostname);

  const result: SnapshotResult = {
    target: url.toString(),
    businessName: options.businessName ?? domain,
    checkedAt: new Date(started).toISOString(),
    durationMs: Date.now() - started,
    emailAuth,
    ssl,
    activity: ['public DNS records', 'a standard security-certificate check'],
  };

  fs.mkdirSync(options.outDir, { recursive: true });
  const files: SnapshotFiles = {
    json: path.join(options.outDir, 'snapshot.json'),
    html: path.join(options.outDir, 'snapshot.html'),
  };
  const html = renderSnapshotHtml(result, options.preparer);
  fs.writeFileSync(files.json, JSON.stringify(result, null, 2));
  fs.writeFileSync(files.html, html);

  if (options.pdf !== false) {
    // Rendered from the HTML string: the browser never visits the client's site.
    // Only Chromium can print PDFs, so a different browser passed in isn't reused.
    const reuse = existingBrowser?.browserType().name() === 'chromium' ? existingBrowser : undefined;
    try {
      const browser = reuse ?? await launchForPdf();
      try {
        const page = await browser.newPage();
        await page.setContent(html, { waitUntil: 'load' });
        const pdfPath = path.join(options.outDir, 'snapshot.pdf');
        await page.pdf({ path: pdfPath, format: 'Letter', printBackground: true, preferCSSPageSize: true });
        await page.close();
        files.pdf = pdfPath;
      } finally {
        if (!reuse) await browser.close();
      }
    } catch (e) {
      // The HTML and JSON are already written: a missing PDF shouldn't lose the snapshot.
      log(`PDF not created (${(e as Error).message.split('\n')[0]}). Open snapshot.html and print it to PDF instead.`);
    }
  }
  return { result, files };
}

/**
 * Playwright's bundled Chromium, or else the installed Google Chrome. Some machines
 * (Windows with Smart App Control) refuse to start the bundled browser, the same reason
 * Scout's --watch mode uses Chrome.
 */
async function launchForPdf(): Promise<Browser> {
  try {
    return await chromium.launch();
  } catch {
    return chromium.launch({ channel: 'chrome' });
  }
}

/**
 * Who prepared the report, from a local config file that git ignores (your phone and email
 * stay off the public repo). Looked up at --config, then $LAUNCHGUARD_CONFIG, then
 * ./launchguard.config.json. Missing file = a neutral "Prepared with LaunchGuard Scout".
 */
export function loadPreparer(configPath?: string): Preparer | undefined {
  const file = configPath ?? process.env.LAUNCHGUARD_CONFIG ?? 'launchguard.config.json';
  if (!fs.existsSync(file)) {
    if (configPath) throw new Error(`config file not found: ${configPath}`);
    return undefined;
  }
  const cfg = JSON.parse(fs.readFileSync(file, 'utf8')) as { preparer?: Preparer };
  if (!cfg.preparer?.name) throw new Error(`${file} has no "preparer.name"`);
  return cfg.preparer;
}
