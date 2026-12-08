/**
 * Journey files: the short, per-site smoke test ("can a customer still get from the
 * homepage to a submitted quote request?"). One JSON file per site, a few steps per journey.
 */

export type JourneyStep =
  | { goto: string }                         // a path or URL on the site's own origin
  | { click: string }                        // any Playwright selector, e.g. role=link[name=/quote/i]
  | { fill: string; value: string }
  | { select: string; value: string }        // an <option> label or value
  | { submit: string }                       // clicks the submit button: runs only with --allow-submit
  | { expectVisible: string }
  | { expectText: string }                   // visible text somewhere on the page
  | { expectUrl: string };                   // a regex tested against the full URL

export interface Journey {
  name: string;
  steps: JourneyStep[];
}

export interface JourneyFile {
  /** The site's name, for the report. */
  site: string;
  baseUrl: string;
  /** Per-step timeout (default 10s). */
  stepTimeoutMs?: number;
  journeys: Journey[];
}

export type StepStatus = 'passed' | 'failed' | 'skipped';

export interface StepResult {
  index: number;   // 1-based, as a person counts
  action: string;  // e.g. 'click role=link[name=/quote/i]'
  status: StepStatus;
  ms: number;
  error?: string;
}

/**
 * passed: every step ran and passed. partial: everything up to a submit passed, and the
 * submit (and what follows it) was skipped because submitting wasn't allowed. failed: a step failed.
 */
export type JourneyStatus = 'passed' | 'partial' | 'failed';

export interface JourneyResult {
  name: string;
  status: JourneyStatus;
  steps: StepResult[];
  finalUrl: string;
  durationMs: number;
  /** Uncaught JavaScript errors the page threw during the journey. */
  pageErrors: string[];
  /** Requests that would have changed something (POST etc.), blocked because submitting wasn't allowed. */
  blockedRequests: string[];
  screenshot?: string;
}

export interface JourneyRunResult {
  site: string;
  baseUrl: string;
  checkedAt: string;
  allowSubmit: boolean;
  durationMs: number;
  journeys: JourneyResult[];
}
