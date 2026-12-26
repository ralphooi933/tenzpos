import { formatRM } from '../../domain/money';
import { FIGURES_DISCLAIMER } from '../../shared/disclaimer';
import type { Table } from './statementTables';

/* A statement as a page to print or save as PDF. Every text is escaped: account names are whatever a person typed. */

export const esc = (s: string): string => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
export const rm = (sen: number): string => (sen < 0 ? `-${formatRM(-sen)}` : formatRM(sen));

export function tableHtml(table: Table, shop: string, words = ''): string {
  const rows = table.rows.map((r) => {
    if (r.style === 'head') return `<tr><th class="head" colspan="${table.columns.length + 1}">${esc(r.label)}</th></tr>`;
    const cells = table.columns.map((_, i) => `<td>${r.values[i] === null || r.values[i] === undefined ? '' : esc(rm(r.values[i]!))}</td>`).join('');
    return `<tr${r.style === 'total' ? ' class="total"' : ''}><td>${esc(r.label)}</td>${cells}</tr>`;
  }).join('');
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'">
<title>${esc(table.title)}</title>
<style>
body{max-width:760px;margin:24px auto;padding:0 16px;background:#fff}
.slip{font:13px/1.4 system-ui,sans-serif;color:#111}.slip h1{margin:0}.slip table{width:100%;border-collapse:collapse;margin-top:12px}
.slip th,.slip td{text-align:right;padding:4px;border-bottom:1px solid #ddd}.slip th:first-child,.slip td:first-child,.slip th.head{text-align:left}
.slip .total td{font-weight:700}.slip .head{padding-top:14px}
</style></head><body><div class="slip">${shop ? `<p>${esc(shop)}</p>` : ''}<h1>${esc(table.title)}</h1>${words ? `<p>${esc(words)}</p>` : ''}
<table><tr><th></th>${table.columns.map((c) => `<th>${esc(c)}</th>`).join('')}</tr>${rows}</table><p>${esc(FIGURES_DISCLAIMER)}</p></div></body></html>`;
}
