import { describe, expect, it } from 'vitest';
import { createResendClient, isIdempotencyConflict, redact, ResendError, RESEND_TIMEOUT_MS, toBase64 } from '../../supabase/functions/_shared/report/resend.ts';

const KEY = 're_TEST_SENTINEL_KEY';

interface Call { url: string; init: RequestInit }

function recorder(reply: () => Response | Promise<Response>): { fetch: typeof fetch; calls: Call[] } {
  const calls: Call[] = [];
  const f = (async (url: string | URL | Request, init?: RequestInit) => {
    calls.push({ url: String(url), init: init ?? {} });
    return reply();
  }) as typeof fetch;
  return { fetch: f, calls };
}

const msg = {
  from: 'Bakery <reports@example.com>',
  to: ['owner@example.com', 'partner@example.com'],
  subject: 'Daily report 2026-11-27 - Test Bakery',
  html: '<p>hi</p>',
  text: 'hi',
  attachments: [{ filename: 'daily-report-2026-11-27.xlsx', content: new Uint8Array([0, 1, 2, 250, 251, 255]) }],
  idempotencyKey: 'daily-report-2026-11-27-v1',
};

const json = (status: number, body: unknown): Response =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

describe('toBase64', () => {
  it('round-trips arbitrary bytes, including large buffers', () => {
    const big = new Uint8Array(200_000).map((_, i) => i % 256);
    expect(new Uint8Array(Buffer.from(toBase64(big), 'base64'))).toEqual(big);
    expect(toBase64(new Uint8Array([]))).toBe('');
  });
});

describe('createResendClient.send', () => {
  it('posts to Resend with bearer, idempotency key and base64 attachments, and returns the id', async () => {
    const r = recorder(() => json(200, { id: 'em_123' }));
    const out = await createResendClient({ apiKey: KEY, fetch: r.fetch }).send(msg);
    expect(out).toEqual({ id: 'em_123' });
    expect(r.calls).toHaveLength(1);
    const { url, init } = r.calls[0]!;
    expect(url).toBe('https://api.resend.com/emails');
    expect(init.method).toBe('POST');
    const h = init.headers as Record<string, string>;
    expect(h['Authorization']).toBe(`Bearer ${KEY}`);
    expect(h['Idempotency-Key']).toBe('daily-report-2026-11-27-v1');
    const body = JSON.parse(String(init.body));
    expect(body.from).toBe(msg.from);
    expect(body.to).toEqual(msg.to);
    expect(body.subject).toBe(msg.subject);
    expect(body.attachments).toHaveLength(1);
    expect(body.attachments[0].filename).toBe('daily-report-2026-11-27.xlsx');
    expect(body.attachments[0].content).toBe(toBase64(msg.attachments[0]!.content));
    expect(new Uint8Array(Buffer.from(body.attachments[0].content, 'base64'))).toEqual(msg.attachments[0]!.content);
  });

  it.each([429, 500, 503])('a %i is a retryable ResendError', async (status) => {
    const r = recorder(() => json(status, { message: 'slow down' }));
    const e = await createResendClient({ apiKey: KEY, fetch: r.fetch }).send(msg).catch((x) => x);
    expect(e).toBeInstanceOf(ResendError);
    expect(e.status).toBe(status);
    expect(e.retryable).toBe(true);
    expect(e.message).toContain(String(status));
    expect(e.message).toContain('slow down');
  });

  it('a 422 is not retryable', async () => {
    const r = recorder(() => json(422, { message: 'Invalid to address' }));
    const e = await createResendClient({ apiKey: KEY, fetch: r.fetch }).send(msg).catch((x) => x);
    expect(e).toBeInstanceOf(ResendError);
    expect(e.retryable).toBe(false);
  });

  it('an aborted or timed out fetch is retryable', async () => {
    const f = (async () => {
      throw new DOMException('The operation was aborted', 'AbortError');
    }) as unknown as typeof fetch;
    const e = await createResendClient({ apiKey: KEY, fetch: f }).send(msg).catch((x) => x);
    expect(e).toBeInstanceOf(ResendError);
    expect(e.retryable).toBe(true);
  });

  it('passes an abort signal using the timeout', async () => {
    const r = recorder(() => json(200, { id: 'x' }));
    await createResendClient({ apiKey: KEY, fetch: r.fetch, timeoutMs: 1234 }).send(msg);
    expect(r.calls[0]!.init.signal).toBeInstanceOf(AbortSignal);
  });

  it('never leaks the key, even when the provider echoes it', async () => {
    const r = recorder(() => json(401, { message: `API key ${KEY} is invalid; Authorization: Bearer ${KEY}` }));
    const e = (await createResendClient({ apiKey: KEY, fetch: r.fetch }).send(msg).catch((x) => x)) as ResendError;
    expect(e.message).not.toContain(KEY);
    expect(e.message).not.toContain('TEST_SENTINEL');
    for (const v of Object.values(e)) expect(String(v)).not.toContain(KEY);
    expect(String(e.stack ?? '').includes(KEY)).toBe(false);
    expect(JSON.stringify(e)).not.toContain(KEY);
  });

  it('a non-JSON body still yields a safe message', async () => {
    const r = recorder(() => new Response(`oops ${KEY}`, { status: 502 }));
    const e = (await createResendClient({ apiKey: KEY, fetch: r.fetch }).send(msg).catch((x) => x)) as ResendError;
    expect(e.retryable).toBe(true);
    expect(e.message).not.toContain(KEY);
  });

  it('a 200 without an id is an error', async () => {
    const r = recorder(() => json(200, {}));
    await expect(createResendClient({ apiKey: KEY, fetch: r.fetch }).send(msg)).rejects.toBeInstanceOf(ResendError);
  });
});

describe('idempotency conflicts', () => {
  it('carries the provider error name, and only invalid_idempotent_request counts as already delivered', async () => {
    const same = recorder(() => json(409, { name: 'invalid_idempotent_request', message: 'different payload' }));
    const e1 = await createResendClient({ apiKey: KEY, fetch: same.fetch }).send(msg).catch((e: unknown) => e);
    expect(e1).toBeInstanceOf(ResendError);
    expect((e1 as ResendError).code).toBe('invalid_idempotent_request');
    expect(isIdempotencyConflict(e1)).toBe(true);

    const busy = recorder(() => json(409, { name: 'concurrent_idempotent_requests', message: 'in flight' }));
    const e2 = await createResendClient({ apiKey: KEY, fetch: busy.fetch }).send(msg).catch((e: unknown) => e);
    expect(isIdempotencyConflict(e2)).toBe(false);

    const other = recorder(() => json(422, { name: 'invalid_idempotent_request', message: 'x' }));
    expect(isIdempotencyConflict(await createResendClient({ apiKey: KEY, fetch: other.fetch }).send(msg).catch((e: unknown) => e))).toBe(false);
    expect(isIdempotencyConflict(new Error('409'))).toBe(false);
  });

  it('keeps a 15 second request timeout by default', () => {
    expect(RESEND_TIMEOUT_MS).toBe(15_000);
  });
});

describe('redact', () => {
  it('removes the given key and anything key-shaped', () => {
    expect(redact('a secret123 b', 'secret123')).toBe('a [redacted] b');
    expect(redact(`x ${KEY} y`)).not.toContain(KEY);
    expect(redact('Authorization: Bearer abc.def-ghi')).not.toContain('abc.def-ghi');
  });
});
