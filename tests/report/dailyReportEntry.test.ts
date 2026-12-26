import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

// The Deno entry cannot be imported here, so check the shape that matters for safety: methods are answered before any
// handler exists, and no handler is ever built with a made-up owner identity.
const src = readFileSync(join(import.meta.dirname, '..', '..', 'supabase', 'functions', 'daily-report', 'index.ts'), 'utf8');

describe('daily-report entry', () => {
  it('answers OPTIONS with 204 and any other non-POST with 405, before building a handler', () => {
    const serve = src.slice(src.indexOf('Deno.serve('));
    const options = serve.indexOf("req.method === 'OPTIONS'");
    const notPost = serve.indexOf("req.method !== 'POST'");
    const build = serve.indexOf('handlerFor(');
    expect(options).toBeGreaterThan(-1);
    expect(serve.slice(options, notPost)).toContain('status: 204');
    expect(serve.slice(notPost, notPost + 120)).toContain('405');
    expect(build).toBeGreaterThan(notPost);
  });

  it('never builds a handler for a placeholder shop or identity', () => {
    expect(src).not.toMatch(/handlerFor\('owner', '0{8}-/);
  });
});
