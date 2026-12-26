// Email renderers. One table-based layout with inline styles only (no <style>, <link>, <script>,
// remote images or fonts), explicit colours on every block so dark-mode clients cannot invert
// text into grey on grey. Every model string passes through esc() at the single point it enters
// markup; the plain-text version carries the text as typed.
import type { ReportModel } from './types.ts';

export function escapeHtml(s: string): string {
  return s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

const esc = escapeHtml;

const FONT = 'font-family:Arial,Helvetica,sans-serif;';
const INK = '#222222';
const MUTED = '#5a5a5a';
const PAGE = '#f1ede6';
const CARD = '#ffffff';
const LINE = '#dcd5c9';
const WARN_BG = '#fff4d6';
const WARN_LINE = '#c98a00';

const block = (bg: string, fg: string, extra = ''): string => `background-color:${bg};color:${fg};${FONT}${extra}`;
const TABLE = 'role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0"';

// Three figures to a row, never wrapping (white-space:nowrap), so the figures fit a 375px phone.
const KPIS_PER_ROW = 3;

function kpiRows(m: ReportModel): string {
  const rows: string[] = [];
  for (let i = 0; i < m.kpis.length; i += KPIS_PER_ROW) {
    const chunk = m.kpis.slice(i, i + KPIS_PER_ROW);
    const w = Math.floor(100 / chunk.length);
    rows.push(
      '<tr>' +
        chunk
          .map(
            (k) =>
              `<td align="center" width="${w}%" style="${block('#faf7f2', INK, `padding:10px 4px;border:1px solid ${LINE};white-space:nowrap;`)}">` +
              `<div style="${block('#faf7f2', MUTED, 'font-size:12px;white-space:nowrap;')}">${esc(k.label)}</div>` +
              `<div style="${block('#faf7f2', INK, 'font-size:14px;font-weight:bold;white-space:nowrap;')}">${esc(k.value)}</div></td>`,
          )
          .join('') +
        '</tr>',
    );
  }
  return rows.join('');
}

// One two-column block per shift (a wide table would push the whole email off a phone screen).
function shiftBlocksHtml(m: ReportModel): string {
  const intro = `<tr><td style="${block(CARD, INK, 'padding:16px 0 0 0;')}"><div style="${block(CARD, INK, 'font-size:16px;font-weight:bold;padding:0 8px;')}">Cash shifts</div></td></tr>`;
  return (
    intro +
    m.shifts
      .map((sh) =>
        sectionHtml(
          {
            heading: `${sh.name} · ${sh.opened}–${sh.closed === 'Open' ? 'still open' : sh.closed}`,
            rows: [
              { label: 'Float', value: sh.float },
              { label: 'Cash in', value: sh.cashIn },
              { label: 'Cash out', value: sh.cashOut },
              { label: 'Expected', value: sh.expected },
              { label: 'Counted', value: sh.counted },
              { label: 'Difference', value: sh.difference },
            ],
          },
          m,
        ),
      )
      .join('')
  );
}

function sectionHtml(s: ReportModel['sections'][number], m: ReportModel): string {
  if (s.heading === 'Cash shifts' && m.shifts.length > 0) return shiftBlocksHtml(m);
  const rows = s.rows
    .map(
      (r) =>
        `<tr><td style="${block(CARD, INK, `padding:5px 8px;border-bottom:1px solid ${LINE};font-size:14px;`)}">${esc(r.label)}</td>` +
        `<td align="right" style="${block(CARD, INK, `padding:5px 8px;border-bottom:1px solid ${LINE};font-size:14px;text-align:right;`)}">${esc(r.value)}</td></tr>`,
    )
    .join('');
  const note = s.note
    ? `<tr><td colspan="2" style="${block(CARD, MUTED, 'padding:5px 8px;font-size:14px;font-style:italic;')}">${esc(s.note)}</td></tr>`
    : '';
  return (
    `<tr><td style="${block(CARD, INK, 'padding:16px 0 4px 0;')}">` +
    `<div style="${block(CARD, INK, 'font-size:16px;font-weight:bold;padding:0 8px;')}">${esc(s.heading)}</div>` +
    `<table ${TABLE} style="${block(CARD, INK)}">${rows}${note}</table>` +
    `</td></tr>`
  );
}

export function renderEmailHtml(m: ReportModel): string {
  const warnings =
    m.warnings.length > 0 || m.syncNote
      ? `<tr><td style="${block(CARD, INK, 'padding:0 0 12px 0;')}">` +
        `<table ${TABLE} style="${block(WARN_BG, INK, `border:2px solid ${WARN_LINE};`)}">` +
        `<tr><td style="${block(WARN_BG, INK, 'padding:10px 12px;font-size:14px;')}">` +
        `<div style="${block(WARN_BG, INK, 'font-weight:bold;padding-bottom:4px;')}">Check before relying on these figures</div>` +
        m.warnings.map((w) => `<div style="${block(WARN_BG, INK, 'padding:2px 0;')}">${esc(w)}</div>`).join('') +
        (m.syncNote ? `<div style="${block(WARN_BG, INK, 'padding:2px 0;')}">${esc(m.syncNote)}</div>` : '') +
        `</td></tr></table></td></tr>`
      : '';

  return (
    `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8">` +
    `<meta name="viewport" content="width=device-width, initial-scale=1">` +
    `<meta name="color-scheme" content="light only"><meta name="supported-color-schemes" content="light only">` +
    `<title>${esc(m.title)}</title></head>` +
    `<body style="margin:0;padding:0;${block(PAGE, INK)}">` +
    `<div style="display:none;max-height:0;overflow:hidden;opacity:0;color:${PAGE};">${esc(m.title)}</div>` +
    `<table ${TABLE} style="${block(PAGE, INK)}"><tr><td align="center" style="${block(PAGE, INK, 'padding:12px 8px;')}">` +
    `<table ${TABLE} style="max-width:600px;width:100%;${block(CARD, INK)}">` +
    `<tr><td style="${block('#3b2a1a', '#ffffff', 'padding:16px;')}">` +
    `<div style="${block('#3b2a1a', '#ffffff', 'font-size:20px;font-weight:bold;')}">${esc(m.title)}</div>` +
    `<div style="${block('#3b2a1a', '#e9dccb', 'font-size:14px;')}">${esc(m.businessName)}</div></td></tr>` +
    `<tr><td style="${block(CARD, INK, 'padding:12px 16px;')}">` +
    `<table ${TABLE} style="${block(CARD, INK)}">` +
    warnings +
    `<tr><td style="${block(CARD, INK)}"><table ${TABLE} aria-label="Key figures" style="${block(CARD, INK)}">${kpiRows(m)}</table></td></tr>` +
    m.sections.map((s) => sectionHtml(s, m)).join('') +
    `</table></td></tr>` +
    `<tr><td style="${block(CARD, MUTED, `padding:10px 16px;font-size:12px;border-top:1px solid ${LINE};`)}">The full detail is in the attached Excel file.</td></tr>` +
    `</table></td></tr></table></body></html>`
  );
}

export function renderEmailText(m: ReportModel): string {
  const out: string[] = [m.title, m.businessName, ''];
  if (m.warnings.length > 0 || m.syncNote) {
    out.push('CHECK BEFORE RELYING ON THESE FIGURES');
    for (const w of m.warnings) out.push(`! ${w}`);
    if (m.syncNote) out.push(`! ${m.syncNote}`);
    out.push('');
  }
  for (const k of m.kpis) out.push(`${k.label}: ${k.value}`);
  for (const s of m.sections) {
    out.push('', s.heading, '-'.repeat(Math.min(s.heading.length, 40)));
    for (const r of s.rows) out.push(`${r.label}: ${r.value}`);
    if (s.note) out.push(s.note);
  }
  out.push('', 'The full detail is in the attached Excel file.');
  return out.join('\n');
}
