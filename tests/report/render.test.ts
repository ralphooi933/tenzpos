import { describe, expect, it } from 'vitest';
import { buildReport } from '../../supabase/functions/_shared/report/build.ts';
import { escapeHtml, renderEmailHtml, renderEmailText } from '../../supabase/functions/_shared/report/render.ts';
import { emptyDay, fullDay, hostileDay, NOW, warningsDay } from './fixture.ts';

const model = (s: Parameters<typeof buildReport>[0]) => buildReport(s, { now: NOW });

describe('escapeHtml', () => {
  it('escapes the five markup characters', () => {
    expect(escapeHtml(`<a href="x">'&'</a>`)).toBe('&lt;a href=&quot;x&quot;&gt;&#39;&amp;&#39;&lt;/a&gt;');
  });
});

describe('renderEmailHtml', () => {
  const m = model(fullDay);
  const html = renderEmailHtml(m);

  it('carries every KPI, shift row and section', () => {
    for (const k of m.kpis) {
      expect(html).toContain(escapeHtml(k.label));
      expect(html).toContain(escapeHtml(k.value));
    }
    for (const s of m.sections) {
      expect(html).toContain(escapeHtml(s.heading));
      if (s.heading === 'Cash shifts') continue; // shown as a table, below
      for (const r of s.rows) {
        expect(html).toContain(escapeHtml(r.label));
        expect(html).toContain(escapeHtml(r.value));
      }
    }
  });

  it('shows each shift as its own two-column block headed with who and when', () => {
    expect(html).toContain('Aina · 08:00–15:00');
    expect(html).toContain('Budi · 15:00–21:00');
    for (const sh of m.shifts) {
      const block = html.slice(html.indexOf(`${sh.name} · ${sh.opened}`));
      for (const [label, value] of [['Float', sh.float], ['Cash in', sh.cashIn], ['Cash out', sh.cashOut], ['Expected', sh.expected], ['Counted', sh.counted], ['Difference', sh.difference]]) {
        expect(block).toContain(`>${label}</td>`);
        expect(block).toContain(`>${escapeHtml(value!)}</td>`);
      }
    }
  });

  it('has no table with more than two cells in a row outside the key figures, so nothing is wider than a phone', () => {
    for (const day of [fullDay, emptyDay, warningsDay, hostileDay]) {
      const h = renderEmailHtml(model(day)).replace(/<table[^>]*aria-label="Key figures"[\s\S]*?<\/table>/, '');
      for (const row of h.split('<tr>').slice(1)) {
        const cells = (row.split('</tr>')[0]!.match(/<t[dh][ >]/g) ?? []).length;
        expect(cells).toBeLessThanOrEqual(2);
      }
      expect(h).not.toMatch(/<th[ >]/);
    }
  });

  it('puts two or three figures in a row, each never wrapping, so it fits a 375px phone', () => {
    const kpiTable = html.match(/<table[^>]*aria-label="Key figures"[\s\S]*?<\/table>/)?.[0] ?? '';
    const rows = kpiTable.split('<tr>').slice(1);
    expect(rows.length).toBeGreaterThanOrEqual(2);
    for (const r of rows) {
      const cells = r.match(/<td /g)?.length ?? 0;
      expect(cells).toBeGreaterThanOrEqual(2);
      expect(cells).toBeLessThanOrEqual(3);
    }
    expect(rows.reduce((n, r) => n + (r.match(/<td /g)?.length ?? 0), 0)).toBe(m.kpis.length);
    for (const k of m.kpis) {
      const cell = kpiTable.split('<td ').find((c) => c.includes(`>${escapeHtml(k.value)}<`))!;
      expect(cell, k.label).toContain('white-space:nowrap');
    }
  });

  it('contains each warning, in a box above the figures', () => {
    const w = model(warningsDay);
    const h = renderEmailHtml(w);
    expect(w.warnings.length).toBeGreaterThan(0);
    for (const x of w.warnings) expect(h).toContain(escapeHtml(x));
    expect(h.indexOf(escapeHtml(w.warnings[0]!))).toBeLessThan(h.indexOf('Total sales'));
    expect(h).toContain('border');
    if (w.syncNote) expect(h).toContain(escapeHtml(w.syncNote));
  });

  it('is table based with only inline styles and nothing remote', () => {
    for (const bad of ['<script', '<style', '<link', 'src=', 'url(', '@import', 'http://', 'https://']) {
      expect(html, bad).not.toContain(bad);
    }
    expect(html).toContain('<table');
    expect(html).toContain('max-width:600px');
    expect(html).toContain('background-color');
    expect(html).toContain('color:');
  });

  it('puts the title in a visually hidden preheader', () => {
    expect(html).toMatch(/display:none[^>]*>[^<]*Daily report - Fri 27 Nov 2026/);
  });

  it('renders an empty day without throwing, no NaN or undefined, and says No sales today', () => {
    const e = renderEmailHtml(model(emptyDay));
    expect(e).toContain('No sales today');
    expect(e).not.toMatch(/NaN|undefined/);
    expect(renderEmailText(model(emptyDay))).toContain('No sales today');
  });

  it('escapes hostile staff text', () => {
    const h = renderEmailHtml(model(hostileDay));
    expect(h).toContain('&lt;img');
    expect(h).toContain('&lt;script&gt;');
    expect(h).toContain('A &amp; B');
    expect(h).toContain('Bakes &amp; &lt;Co&gt; &quot;Best&quot;');
    expect(h).not.toContain('<img');
    expect(h).not.toContain('<script');
  });
});

describe('renderEmailText', () => {
  it('carries every figure and warning', () => {
    const m = model(warningsDay);
    const t = renderEmailText(m);
    for (const k of m.kpis) expect(t).toContain(`${k.label}: ${k.value}`);
    for (const s of m.sections) {
      expect(t).toContain(s.heading);
      for (const r of s.rows) expect(t).toContain(`${r.label}: ${r.value}`);
    }
    for (const w of m.warnings) expect(t).toContain(w);
    expect(t).toContain(m.title);
  });

  it('keeps hostile text as typed', () => {
    const t = renderEmailText(model(hostileDay));
    expect(t).toContain('<img src=x onerror=alert(1)>');
    expect(t).toContain('A & B');
    expect(t).not.toContain('&amp;');
  });
});
