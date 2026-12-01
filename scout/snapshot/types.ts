/**
 * LaunchGuard Lead-Path Snapshot: shared types.
 *
 * A snapshot is passive: public DNS lookups and a TLS handshake (later: normal page loads
 * and Google PageSpeed). It never submits a form, logs in, or probes for weaknesses.
 */

/** Matches the sales-kit pills: OK (green), Check (amber), Fix (red). */
export type Status = 'ok' | 'check' | 'fix';

export interface CheckResult {
  status: Status;
  /** Short technical summary, e.g. "p=none" or "4 DNS lookups". */
  summary: string;
  /** Plain-English explanation for the business owner. */
  explanation: string;
}

export interface EmailAuthResult {
  domain: string;
  spf: CheckResult & { record?: string; lookups?: number };
  dmarc: CheckResult & { record?: string; policy?: string };
  dkim: CheckResult & { selectorsFound: string[]; selectorsTried: string[] };
  mx: CheckResult & { hosts: string[] };
  /** Worst of the four, for the one-line row in the report. */
  overall: Status;
}

export interface SslResult extends CheckResult {
  host: string;
  issuer?: string;
  validTo?: string;
  daysLeft?: number;
}

export interface SnapshotResult {
  target: string;
  /** The business name shown in the report title (defaults to the host). */
  businessName: string;
  checkedAt: string;
  durationMs: number;
  emailAuth: EmailAuthResult;
  ssl: SslResult;
  /** Exactly what network activity the snapshot performed, for the "passive only" record. */
  activity: string[];
}

/** Who prepared the report. Kept in a local, git-ignored config file: never in the repo. */
export interface Preparer {
  name: string;
  phone?: string;
  email?: string;
  tagline?: string;
}
