import { test, expect, Browser } from '@playwright/test';
import { runScout } from '../../scout/crawl';
import { startBenchmarkSite } from './benchmark-site';

/** Fixes from benchmarking Scout against the GOV.UK accessibility-tool-audit test pages. */

async function scan(outDir: string, browser: Browser) {
  const site = await startBenchmarkSite();
  const log: string[] = [];
  try {
    const result = await runScout({
      profile: { name: 'benchmark', startUrl: `${site.origin}/` },
      maxPages: 10, delayMs: 0, outDir, mode: 'authorized', log: (m) => log.push(m),
    }, browser);
    return { result, log };
  } finally {
    await site.close();
  }
}

const path = (u: string) => new URL(u).pathname;

test.describe('Scout: benchmark fixes', () => {
  let scanned: Awaited<ReturnType<typeof scan>>;
  test.beforeAll(async ({ browser }, testInfo) => {
    scanned = await scan(testInfo.outputPath('benchmark'), browser);
  });

  const rulesOn = (p: string) => scanned.result.findings.filter((f) => f.pages.some((u) => path(u) === p));
  /** Scout's own retries of a page (the browser's internal retries don't show up here). */
  const retriesOf = (p: string) => {
    let current = '';
    let n = 0;
    for (const line of scanned.log) {
      const m = /^\[\d+\/\d+\] (\S+)/.exec(line);
      if (m) current = path(m[1]);
      else if (current === p && /retrying once/.test(line)) n++;
    }
    return n;
  };

  test('reports problems only axe best-practice rules catch, as low-severity best practices', () => {
    const found = rulesOn('/structure');
    const ids = found.map((f) => f.rule);
    expect(ids).toEqual(expect.arrayContaining(['a11y:heading-order', 'a11y:empty-heading', 'a11y:tabindex', 'a11y:empty-table-header']));
    for (const f of found.filter((x) => ['a11y:heading-order', 'a11y:empty-heading', 'a11y:tabindex', 'a11y:empty-table-header'].includes(x.rule))) {
      expect(f.title, f.rule).toMatch(/^Best practice: /);
      expect(f.severity, f.rule).toBe('low');
      expect(f.confidence, f.rule).toBe('heuristic');
      expect(f.wcag ?? [], `${f.rule} is not a WCAG failure`).toEqual([]);
    }
  });

  test('leaves out the "region" rule, which flags every page of a typical site', () => {
    expect(scanned.result.findings.map((f) => f.rule)).not.toContain('a11y:region');
    expect(rulesOn('/'), 'the home page has content outside landmarks and nothing else').toEqual([]);
  });

  test('a dropped connection is retried once, and the page is scanned normally', () => {
    expect(retriesOf('/blip'), `Scout retried once. Log:\n${scanned.log.join('\n')}`).toBe(1);
    const blip = scanned.result.pages.find((p) => path(p.url) === '/blip');
    expect(blip?.status).toBe(200);
    expect(rulesOn('/blip').map((f) => f.rule)).toEqual([]);
  });

  test('a page that never loads is reported once as failed, not as a duplicate or a changing page', () => {
    expect(retriesOf('/down'), 'retried once, then given up').toBe(1);
    const down = rulesOn('/down');
    expect(down.map((f) => f.rule)).toEqual(['page-failed-to-load']);
    expect(down[0].severity).toBe('high');
    expect(scanned.result.duplicates?.map((d) => path(d.url)) ?? []).not.toContain('/down');
    expect(scanned.result.findings.map((f) => f.rule)).not.toContain('page-check-incomplete');
    expect(scanned.result.pages.find((p) => path(p.url) === '/down')?.status).toBeNull();
  });

  test('the pages around the failure are unaffected', () => {
    const paths = scanned.result.pages.map((p) => path(p.url)).sort();
    expect(paths).toEqual(['/', '/about', '/blip', '/down', '/structure']);
    // Found while writing these tests: the browser's error page for /down interrupted the
    // load of the next page, so a healthy page was reported as failed too.
    const failed = scanned.result.findings.filter((f) => f.rule === 'page-failed-to-load').flatMap((f) => f.pages.map(path));
    expect(failed, 'only the page that is really down').toEqual(['/down']);
    for (const p of scanned.result.pages.filter((x) => path(x.url) !== '/down')) {
      expect(p.status, path(p.url)).toBe(200);
    }
    expect(scanned.result.aborted).toBeUndefined();
  });
});
