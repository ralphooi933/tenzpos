import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const doc = readFileSync('docs/go-live.md', 'utf8');

describe('docs/go-live.md', () => {
  it.each([
    'supabase link', 'supabase db push', 'Name your shop', 'VITE_BILLING_MODE', 'daily_report_url', 'daily_report_cron_secret', 'cron.schedule',
    'supabase functions deploy daily-report', 'RESEND_API_KEY', 'REPORT_FROM', 'ALERT_EMAIL', 'CRON_SECRET',
    'you@example.com', 'ANDROID_DEBUG_KEYSTORE_BASE64', 'VITE_SUPABASE_URL', 'VITE_SUPABASE_ANON_KEY',
    '/backoffice.html', 'docs/tablet-setup.md', 'Free-tier limits', 'Singapore', 'Private',
  ])('mentions %s', (s) => {
    expect(doc.toLowerCase()).toContain(s.toLowerCase());
  });
  it('no longer uses the removed owner_invite table', () => {
    expect(doc).not.toContain('owner_invite');
    expect(readFileSync('docs/local-supabase.md', 'utf8')).not.toContain('owner_invite');
  });
  it('contains a final checklist and no key-looking values', () => {
    expect(doc).toContain('## Final checklist');
    expect(doc).not.toMatch(/re_[A-Za-z0-9]{20,}|eyJ[A-Za-z0-9_-]{20,}/);
  });
});
