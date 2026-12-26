import type { Plugin } from 'vite';

const block = (name: string) => new RegExp(`<!--${name}-->[\\s\\S]*?<!--/${name}-->\\r?\\n?`, 'g');

/**
 * Edits the static pages at build time, so neither needs script on the page:
 * VITE_LEGAL_REVIEWED=1 removes the "DRAFT" banner from the legal pages (it shows otherwise), and
 * VITE_BILLING_MODE=selfhost removes the hosted-only terms checkbox from the sign-up form.
 */
export function transformLegalHtml(html: string, env: Record<string, unknown>): string {
  let out = html;
  if (env.VITE_LEGAL_REVIEWED === '1') out = out.replace(block('draft-banner'), '');
  if (env.VITE_BILLING_MODE === 'selfhost') out = out.replace(block('hosted-only'), '');
  return out;
}

export function legalHtml(): Plugin {
  let env: Record<string, unknown> = {};
  return {
    name: 'legal-html',
    configResolved(config) {
      env = config.env;
    },
    transformIndexHtml: {
      order: 'pre',
      handler: (html) => transformLegalHtml(html, env),
    },
  };
}
