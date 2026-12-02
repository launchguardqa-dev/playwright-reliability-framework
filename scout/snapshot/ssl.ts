import * as tls from 'tls';
import { SslResult } from './types';

/** Certificates expiring sooner than this get a "Check". */
export const SSL_WARN_DAYS = 14;

/** What a TLS handshake tells us, before grading. */
export interface TlsFacts {
  host: string;
  /** false: couldn't connect on port 443 at all. */
  connected: boolean;
  /** Chain and hostname verified by Node's normal trust store. */
  authorized?: boolean;
  /** e.g. CERT_HAS_EXPIRED, ERR_TLS_CERT_ALTNAME_INVALID, DEPTH_ZERO_SELF_SIGNED_CERT. */
  error?: string;
  issuer?: string;
  validTo?: Date;
}

/** Turns handshake facts into an OK / Check / Fix result. Pure, so it's easy to test. */
export function gradeSsl(f: TlsFacts, now = new Date()): SslResult {
  const base = { host: f.host, issuer: f.issuer, validTo: f.validTo?.toISOString() };
  if (!f.connected) {
    return { ...base, status: 'fix', summary: 'No HTTPS',
      explanation: 'The site doesn’t answer on HTTPS. Browsers mark it “Not secure”, which scares customers away from forms.' };
  }
  const daysLeft = f.validTo ? Math.floor((f.validTo.getTime() - now.getTime()) / 86_400_000) : undefined;
  if (daysLeft !== undefined && daysLeft < 0) {
    return { ...base, daysLeft, status: 'fix', summary: `Expired ${-daysLeft} day${daysLeft === -1 ? '' : 's'} ago`,
      explanation: 'The security certificate has expired. Visitors see a full-page browser warning instead of your site.' };
  }
  if (!f.authorized) {
    const why = /ALTNAME|HOSTNAME/i.test(f.error ?? '') ? 'is for a different web address'
      : /SELF_SIGNED|UNABLE_TO_GET_ISSUER|UNABLE_TO_VERIFY/i.test(f.error ?? '') ? 'isn’t from a trusted authority'
        : 'isn’t valid';
    return { ...base, daysLeft, status: 'fix', summary: `Invalid (${f.error ?? 'unverified'})`,
      explanation: `The security certificate ${why}. Visitors see a browser warning instead of your site.` };
  }
  if (daysLeft !== undefined && daysLeft < SSL_WARN_DAYS) {
    return { ...base, daysLeft, status: 'check', summary: `Expires in ${daysLeft} day${daysLeft === 1 ? '' : 's'}`,
      explanation: `The security certificate expires in ${daysLeft} day${daysLeft === 1 ? '' : 's'}. If it isn’t renewed automatically, visitors will soon see a warning.` };
  }
  return { ...base, daysLeft, status: 'ok', summary: `Valid${daysLeft !== undefined ? `, ${daysLeft} days left` : ''}`,
    explanation: 'Valid and up to date.' };
}

/** One TLS handshake on port 443, the same one any browser makes. No HTTP request is sent. */
export function readTls(host: string, port = 443, timeoutMs = 10_000): Promise<TlsFacts> {
  return new Promise((resolve) => {
    let settled = false;
    const done = (facts: TlsFacts) => {
      if (settled) return;
      settled = true;
      socket.destroy();
      resolve(facts);
    };
    // rejectUnauthorized: false so a bad certificate can still be read and described.
    const socket = tls.connect({ host, port, servername: host, rejectUnauthorized: false, timeout: timeoutMs }, () => {
      const cert = socket.getPeerCertificate();
      const issuer = cert?.issuer ? (cert.issuer.O || cert.issuer.CN) : undefined;
      done({
        host,
        connected: true,
        authorized: socket.authorized,
        error: socket.authorizationError ? String(socket.authorizationError) : undefined,
        issuer: Array.isArray(issuer) ? issuer[0] : issuer,
        validTo: cert?.valid_to ? new Date(cert.valid_to) : undefined,
      });
    });
    socket.on('timeout', () => done({ host, connected: false }));
    socket.on('error', () => done({ host, connected: false }));
  });
}

export async function checkSsl(host: string, port = 443): Promise<SslResult> {
  return gradeSsl(await readTls(host, port));
}
