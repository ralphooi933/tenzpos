// A small Resend client over an injected fetch. The API key is a secret: it only ever appears in
// the Authorization header, and every message that leaves this module passes through redact().

import { toBase64 } from '../bytes.ts';

export { toBase64 };

export interface EmailMessage {
  from: string;
  to: string[];
  subject: string;
  html: string;
  text: string;
  attachments: Array<{ filename: string; content: Uint8Array }>;
  idempotencyKey: string;
}

export class ResendError extends Error {
  status: number;
  retryable: boolean;
  /** Resend's own error name, for example `invalid_idempotent_request`; null when it gave none. */
  code: string | null;
  constructor(message: string, status: number, retryable: boolean, code: string | null = null) {
    super(message);
    this.name = 'ResendError';
    this.status = status;
    this.retryable = retryable;
    this.code = code;
  }
}

/**
 * True when Resend answers "this Idempotency-Key was already used with a different payload". For a retry
 * of a report that means the first attempt was delivered (the key only exists once Resend accepted it), so
 * the caller treats the report as sent. `concurrent_idempotent_requests` is deliberately not this: there
 * the first request may still fail, so it stays an ordinary retryable failure.
 */
export function isIdempotencyConflict(e: unknown): boolean {
  return e instanceof ResendError && e.status === 409 && e.code === 'invalid_idempotent_request';
}

/** Removes the given secret and anything shaped like a Resend key or a bearer token from `text`. */
export function redact(text: string, secret?: string): string {
  let out = text;
  if (secret) out = out.split(secret).join('[redacted]');
  return out
    .replace(/\bre_[A-Za-z0-9_]{8,}/g, '[redacted]')
    .replace(/\bBearer\s+[A-Za-z0-9._~+/=-]+/gi, 'Bearer [redacted]');
}

const ENDPOINT = 'https://api.resend.com/emails';

/** One Resend call gives up after this long. run.ts budgets the whole function around it. */
export const RESEND_TIMEOUT_MS = 15_000;

export function createResendClient(o: {
  apiKey: string;
  fetch: typeof fetch;
  timeoutMs?: number;
}): { send(m: EmailMessage): Promise<{ id: string }> } {
  const timeoutMs = o.timeoutMs ?? RESEND_TIMEOUT_MS;
  return {
    async send(m) {
      const payload = JSON.stringify({
        from: m.from,
        to: m.to,
        subject: m.subject,
        html: m.html,
        text: m.text,
        attachments: m.attachments.map((a) => ({ filename: a.filename, content: toBase64(a.content) })),
      });
      let res: Response;
      try {
        res = await o.fetch(ENDPOINT, {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${o.apiKey}`,
            'Content-Type': 'application/json',
            'Idempotency-Key': m.idempotencyKey,
          },
          body: payload,
          signal: AbortSignal.timeout(timeoutMs),
        });
      } catch (e) {
        const name = (e as { name?: string } | null)?.name;
        const timedOut = name === 'AbortError' || name === 'TimeoutError';
        // The original error text is dropped: it could echo a header. Network trouble is retryable.
        throw new ResendError(timedOut ? 'Resend request timed out' : 'Resend request failed', 0, true);
      }

      let raw = '';
      try {
        raw = await res.text();
      } catch {
        raw = '';
      }
      let parsed: unknown = null;
      try {
        parsed = raw ? JSON.parse(raw) : null;
      } catch {
        parsed = null;
      }

      if (res.ok) {
        const id = (parsed as { id?: unknown } | null)?.id;
        if (typeof id !== 'string' || id === '') throw new ResendError('Resend accepted the request but returned no id', res.status, false);
        return { id };
      }

      const providerName = (parsed as { name?: unknown } | null)?.name;
      const code = typeof providerName === 'string' ? providerName : null;
      const providerMessage = (parsed as { message?: unknown } | null)?.message;
      const text = typeof providerMessage === 'string' ? providerMessage : raw;
      const clean = redact(text, o.apiKey).slice(0, 300);
      const retryable = res.status === 429 || res.status >= 500;
      throw new ResendError(`Resend ${res.status}: ${clean}`.trim(), res.status, retryable, code);
    },
  };
}
