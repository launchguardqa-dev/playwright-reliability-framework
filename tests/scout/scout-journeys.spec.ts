import { test, expect, Browser } from '@playwright/test';
import * as fs from 'fs';
import { parseJourneyFile, runJourneys } from '../../scout/journey/run';
import { JourneyFile, JourneyStep } from '../../scout/journey/types';
import { JourneySiteOptions, startJourneySite } from './journey-site';

/**
 * Journeys: a short per-site smoke test of the path a customer takes. The safety rule under
 * test throughout: nothing is ever submitted unless submitting was explicitly allowed.
 */

const QUOTE: JourneyStep[] = [
  { goto: '/' },
  { expectVisible: 'a[href^="tel:+1"]' },
  { click: 'role=link[name=/get a quote/i]' },
  { fill: 'role=textbox[name="Your name"]', value: 'Quality Runner test' },
  { fill: 'role=textbox[name="Email"]', value: '{{env:JOURNEY_TEST_EMAIL}}' },
  { select: 'role=combobox[name="Service"]', value: 'Water heater' },
  { fill: 'role=textbox[name="Message"]', value: 'Automated test on {{date}}, please ignore' },
  { submit: 'role=button[name="Send request"]' },
  { expectUrl: '/thanks$' },
  { expectText: 'we’ll be in touch' },
];

async function run(steps: JourneyStep[], opts: { allowSubmit?: boolean; site?: JourneySiteOptions; outDir: string }, browser: Browser) {
  const site = await startJourneySite(opts.site);
  try {
    const file: JourneyFile = { site: 'Acme Plumbing', baseUrl: site.origin, stepTimeoutMs: 2000, journeys: [{ name: 'Request a quote', steps }] };
    const result = await runJourneys(file, { allowSubmit: opts.allowSubmit ?? false, outDir: opts.outDir }, browser);
    return { result, journey: result.journeys[0], site };
  } finally {
    await site.close();
  }
}

const statuses = (j: { steps: { status: string }[] }) => j.steps.map((s) => s.status);

test.describe('Scout journeys: per-site smoke tests', () => {
  test.beforeAll(() => { process.env.JOURNEY_TEST_EMAIL = 'qa@example.com'; });
  test.afterAll(() => { delete process.env.JOURNEY_TEST_EMAIL; });

  test('with --allow-submit, the whole journey runs and the server gets exactly one submission', async ({ browser }, testInfo) => {
    const { journey, site } = await run(QUOTE, { allowSubmit: true, outDir: testInfo.outputPath() }, browser);
    expect(journey.status).toBe('passed');
    expect(statuses(journey)).toEqual(Array(QUOTE.length).fill('passed'));
    expect(new URL(journey.finalUrl).pathname).toBe('/thanks');
    expect(site.submissions).toHaveLength(1);
    const today = new Date().toISOString().slice(0, 10);
    expect(site.submissions[0]).toEqual({
      name: 'Quality Runner test', email: 'qa@example.com', service: 'Water heater',
      message: `Automated test on ${today}, please ignore`,
    });
  });

  test('without --allow-submit, it stops at the submit step and nothing reaches the server', async ({ browser }, testInfo) => {
    const { journey, site } = await run(QUOTE, { outDir: testInfo.outputPath() }, browser);
    expect(journey.status).toBe('partial');
    expect(statuses(journey)).toEqual([...Array(7).fill('passed'), 'skipped', 'skipped', 'skipped']);
    expect(journey.steps[7].error).toMatch(/--allow-submit/);
    expect(site.submissions).toHaveLength(0);
    expect(site.requests.filter((r) => r.method !== 'GET')).toEqual([]);
  });

  test('without --allow-submit, even clicking a submit button sends nothing (non-GET requests are blocked)', async ({ browser }, testInfo) => {
    const sneaky = QUOTE.map((s) => ('submit' in s ? { click: s.submit } : s));
    const { journey, site } = await run(sneaky, { outDir: testInfo.outputPath() }, browser);
    expect(site.submissions).toHaveLength(0);
    expect(site.requests.filter((r) => r.method !== 'GET')).toEqual([]);
    expect(journey.blockedRequests).toEqual([expect.stringMatching(/^POST .*\/thanks$/)]);
    expect(journey.status, 'the thank-you page never arrives').toBe('failed');
  });

  test('a renamed link fails at that step, with a screenshot, and skips the rest', async ({ browser }, testInfo) => {
    const { journey } = await run(QUOTE, { allowSubmit: true, site: { quoteLinkText: 'Request pricing' }, outDir: testInfo.outputPath() }, browser);
    expect(journey.status).toBe('failed');
    expect(statuses(journey)).toEqual(['passed', 'passed', 'failed', ...Array(7).fill('skipped')]);
    expect(journey.steps[2]).toMatchObject({ index: 3, action: 'click role=link[name=/get a quote/i]' });
    expect(journey.steps[2].error).toMatch(/not found|timeout/i);
    expect(fs.existsSync(journey.screenshot!), 'failure screenshot').toBe(true);
  });

  test('a goto to another site is refused before any request is made', async ({ browser }, testInfo) => {
    const other = await startJourneySite();
    try {
      const { journey } = await run([{ goto: '/' }, { goto: `${other.origin}/quote` }], { outDir: testInfo.outputPath() }, browser);
      expect(statuses(journey)).toEqual(['passed', 'failed']);
      expect(journey.steps[1].error).toMatch(/outside .*127\.0\.0\.1/);
      expect(other.requests).toEqual([]);
    } finally {
      await other.close();
    }
  });

  test('a missing {{env:...}} value fails the step by name, without typing anything', async ({ browser }, testInfo) => {
    const steps: JourneyStep[] = [{ goto: '/quote' }, { fill: 'role=textbox[name="Email"]', value: '{{env:JOURNEY_UNSET_VAR}}' }];
    const { journey } = await run(steps, { outDir: testInfo.outputPath() }, browser);
    expect(statuses(journey)).toEqual(['passed', 'failed']);
    expect(journey.steps[1].error).toMatch(/JOURNEY_UNSET_VAR is not set/);
  });

  test("records the page's uncaught JavaScript errors without failing the journey", async ({ browser }, testInfo) => {
    const { journey } = await run([{ goto: '/' }, { expectText: 'Get a quote' }], { site: { throwOnHome: true }, outDir: testInfo.outputPath() }, browser);
    expect(journey.status).toBe('passed');
    expect(journey.pageErrors).toEqual([expect.stringMatching(/undefinedFunction/)]);
  });

  test('a journey file with a mistake is rejected with where the mistake is', () => {
    const base = { site: 'x', baseUrl: 'https://x.com', journeys: [{ name: 'Quote', steps: [{ goto: '/' }] }] };
    expect(() => parseJourneyFile(base)).not.toThrow();
    expect(() => parseJourneyFile({ ...base, baseUrl: 'x.com' })).toThrow(/baseUrl/);
    expect(() => parseJourneyFile({ ...base, journeys: [] })).toThrow(/at least one journey/);
    expect(() => parseJourneyFile({ ...base, journeys: [{ name: 'Quote', steps: [{ goto: '/' }, { tap: 'button' }] }] }))
      .toThrow(/"Quote" step 2: unknown step/);
    expect(() => parseJourneyFile({ ...base, journeys: [{ name: 'Quote', steps: [{ fill: 'input' }] }] }))
      .toThrow(/"Quote" step 1: "fill" needs a "value"/);
  });
});
