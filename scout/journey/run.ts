import * as fs from 'fs';
import * as path from 'path';
import { Browser, chromium, Page } from '@playwright/test';
import { Journey, JourneyFile, JourneyResult, JourneyRunResult, JourneyStep, StepResult } from './types';

/**
 * Runs a site's journey file: each journey in a fresh browser context, step by step, stopping
 * at the first failure. No AI at run time: the same file gives the same run every time.
 *
 * Safe by default. Unless allowSubmit is set (the client has agreed to test submissions):
 * a "submit" step and everything after it are skipped, and as a backstop every request that
 * could change something (anything but GET/HEAD/OPTIONS) is blocked in the browser, so even a
 * "click" on a submit button sends nothing.
 */

export interface JourneyOptions {
  allowSubmit: boolean;
  outDir: string;
  watch?: { slowMo: number };
  log?: (m: string) => void;
}

const DEFAULT_STEP_TIMEOUT_MS = 10_000;
const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);
const STEP_KINDS = ['goto', 'click', 'fill', 'select', 'submit', 'expectVisible', 'expectText', 'expectUrl'] as const;
type StepKind = typeof STEP_KINDS[number];

/** Checks a parsed journey file and says exactly where a mistake is. */
export function parseJourneyFile(raw: unknown): JourneyFile {
  const f = raw as Partial<JourneyFile>;
  if (!f || typeof f !== 'object') throw new Error('journey file must be a JSON object');
  if (typeof f.site !== 'string' || !f.site) throw new Error('journey file needs "site" (the business name)');
  if (typeof f.baseUrl !== 'string' || !/^https?:\/\//i.test(f.baseUrl)) throw new Error('journey file needs "baseUrl", a full http(s):// URL');
  if (!Array.isArray(f.journeys) || f.journeys.length === 0) throw new Error('journey file needs at least one journey');
  f.journeys.forEach((j, ji) => {
    const name = typeof j?.name === 'string' && j.name ? j.name : `#${ji + 1}`;
    if (name.startsWith('#')) throw new Error(`journey ${name} needs a "name"`);
    if (!Array.isArray(j.steps) || j.steps.length === 0) throw new Error(`journey "${name}" has no steps`);
    j.steps.forEach((s, si) => {
      const where = `journey "${name}" step ${si + 1}`;
      const kinds = Object.keys(s ?? {}).filter((k) => k !== 'value');
      const kind = kinds[0] as StepKind;
      if (kinds.length !== 1 || !STEP_KINDS.includes(kind)) {
        throw new Error(`${where}: unknown step ${JSON.stringify(s)}. Use one of: ${STEP_KINDS.join(', ')}`);
      }
      if (typeof (s as Record<string, unknown>)[kind] !== 'string') throw new Error(`${where}: "${kind}" must be a string`);
      const needsValue = kind === 'fill' || kind === 'select';
      if (needsValue && typeof (s as { value?: unknown }).value !== 'string') throw new Error(`${where}: "${kind}" needs a "value"`);
    });
  });
  return f as JourneyFile;
}

export function loadJourneyFile(file: string): JourneyFile {
  return parseJourneyFile(JSON.parse(fs.readFileSync(file, 'utf8')));
}

/** {{date}}, {{timestamp}} and {{env:NAME}}, so test emails and passwords stay out of the file. */
function fillTemplate(value: string, now: Date): string {
  return value.replace(/\{\{\s*(date|timestamp|env:([A-Za-z_][A-Za-z0-9_]*))\s*\}\}/g, (_m, key: string, envName?: string) => {
    if (key === 'date') return now.toISOString().slice(0, 10);
    if (key === 'timestamp') return now.toISOString().replace(/[-:]/g, '').slice(0, 15);
    const v = process.env[envName!];
    if (v === undefined || v === '') throw new Error(`{{env:${envName}}}: ${envName} is not set`);
    return v;
  });
}

function stepParts(step: JourneyStep): { kind: StepKind; target: string; action: string } {
  const kind = Object.keys(step).find((k) => k !== 'value') as StepKind;
  const target = (step as Record<string, string>)[kind];
  return { kind, target, action: `${kind} ${target}` };
}

/** Playwright's errors are long; keep the line a person needs. */
function shortError(e: unknown, timeoutMs: number): string {
  const msg = (e as Error).message ?? String(e);
  if (/Timeout \d+ms exceeded/.test(msg)) return `not found or not ready within ${timeoutMs / 1000}s`;
  return msg.split('\n')[0].replace(/^\w+\.\w+: /, '');
}

async function runStep(page: Page, step: JourneyStep, file: JourneyFile, timeout: number, now: Date): Promise<void> {
  const { kind, target } = stepParts(step);
  const base = new URL(file.baseUrl);
  switch (kind) {
    case 'goto': {
      const url = new URL(target, base);
      if (url.origin !== base.origin) throw new Error(`${url} is outside ${base.origin}; journeys stay on the site's own origin`);
      await page.goto(url.toString(), { timeout });
      return;
    }
    case 'click':
    case 'submit':
      await page.locator(target).click({ timeout });
      return;
    case 'fill': {
      const value = fillTemplate((step as { value: string }).value, now);
      await page.locator(target).fill(value, { timeout });
      return;
    }
    case 'select':
      await page.locator(target).selectOption(fillTemplate((step as { value: string }).value, now), { timeout });
      return;
    case 'expectVisible':
      await page.locator(target).first().waitFor({ state: 'visible', timeout });
      return;
    case 'expectText':
      await page.getByText(target).first().waitFor({ state: 'visible', timeout });
      return;
    case 'expectUrl':
      await page.waitForURL(new RegExp(target), { timeout });
      return;
  }
}

async function runJourney(browser: Browser, file: JourneyFile, journey: Journey, options: JourneyOptions, log: (m: string) => void): Promise<JourneyResult> {
  const started = Date.now();
  const now = new Date(started);
  const timeout = file.stepTimeoutMs ?? DEFAULT_STEP_TIMEOUT_MS;
  const context = await browser.newContext();
  const page = await context.newPage();
  const pageErrors: string[] = [];
  const blockedRequests: string[] = [];
  page.on('pageerror', (e) => pageErrors.push(e.message));
  if (!options.allowSubmit) {
    await context.route('**/*', (route) => {
      const req = route.request();
      if (SAFE_METHODS.has(req.method())) return route.continue();
      blockedRequests.push(`${req.method()} ${req.url()}`);
      return route.abort('blockedbyclient');
    });
  }

  const steps: StepResult[] = [];
  let status: JourneyResult['status'] = 'passed';
  let screenshot: string | undefined;
  log(`${journey.name}`);
  for (const [i, step] of journey.steps.entries()) {
    const { kind, action } = stepParts(step);
    const index = i + 1;
    if (status !== 'passed') {
      steps.push({ index, action, status: 'skipped', ms: 0 });
      continue;
    }
    if (kind === 'submit' && !options.allowSubmit) {
      status = 'partial';
      steps.push({ index, action, status: 'skipped', ms: 0, error: 'not run: submitting needs --allow-submit (the site owner’s permission)' });
      log(`  - ${index} ${action}  (skipped: no --allow-submit; the rest of this journey is skipped)`);
      continue;
    }
    const t0 = Date.now();
    try {
      await runStep(page, step, file, timeout, now);
      steps.push({ index, action, status: 'passed', ms: Date.now() - t0 });
      log(`  ✓ ${index} ${action}`);
    } catch (e) {
      status = 'failed';
      const error = shortError(e, timeout);
      steps.push({ index, action, status: 'failed', ms: Date.now() - t0, error });
      log(`  ✗ ${index} ${action}: ${error}`);
      screenshot = path.join(options.outDir, `${slug(journey.name)}-step${index}.png`);
      await page.screenshot({ path: screenshot }).catch(() => { screenshot = undefined; });
    }
  }
  const finalUrl = page.url();
  await context.close();
  return { name: journey.name, status, steps, finalUrl, durationMs: Date.now() - started, pageErrors, blockedRequests, screenshot };
}

const slug = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'journey';

export async function runJourneys(file: JourneyFile, options: JourneyOptions, existingBrowser?: Browser): Promise<JourneyRunResult> {
  const log = options.log ?? (() => {});
  const started = Date.now();
  fs.mkdirSync(options.outDir, { recursive: true });
  const browser = existingBrowser ?? await launch(options.watch);
  try {
    const journeys: JourneyResult[] = [];
    for (const journey of file.journeys) journeys.push(await runJourney(browser, file, journey, options, log));
    const result: JourneyRunResult = {
      site: file.site, baseUrl: file.baseUrl, checkedAt: new Date(started).toISOString(),
      allowSubmit: options.allowSubmit, durationMs: Date.now() - started, journeys,
    };
    fs.writeFileSync(path.join(options.outDir, 'journeys.json'), JSON.stringify(result, null, 2));
    return result;
  } finally {
    if (!existingBrowser) await browser.close();
  }
}

/** Watch mode opens the installed Chrome, visibly. Otherwise bundled Chromium, falling back to Chrome. */
async function launch(watch?: { slowMo: number }): Promise<Browser> {
  if (watch) return chromium.launch({ headless: false, channel: 'chrome', slowMo: watch.slowMo });
  try {
    return await chromium.launch();
  } catch {
    return chromium.launch({ channel: 'chrome' });
  }
}
