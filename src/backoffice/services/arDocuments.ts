import { formatDateDMY } from '../../domain';
import { AGING_LABELS, qtyText, type Invoice, type Party, type Statement } from './booksAr';
import { esc, rm } from './statementHtml';

/*
 * The printable invoice and statement of account, and the reminder the owner sends by themselves. Plain HTML with every text
 * escaped: names and notes are whatever a person typed.
 */

export const E_INVOICE_NOTICE = 'This is not a validated LHDN e-invoice. It has not been sent to MyInvois.';

const table = (head: string[], rows: string[][]): string =>
  `<table><tr>${head.map((h) => `<th>${esc(h)}</th>`).join('')}</tr>${rows
    .map((r) => `<tr>${r.map((c) => `<td>${esc(c)}</td>`).join('')}</tr>`)
    .join('')}</table>`;

const party = (p: Party): string =>
  [p.name, p.regNo ? `Registration no. ${p.regNo}` : '', p.sstNo ? `SST no. ${p.sstNo}` : '', p.tin ? `TIN ${p.tin}` : '', p.address,
   p.phone ? `Phone ${p.phone}` : '']
    .filter(Boolean)
    .map((line) => esc(line))
    .join('<br>');

const page = (title: string, body: string): string => `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'">
<title>${esc(title)}</title>
<style>
body{max-width:720px;margin:24px auto;padding:0 16px;background:#fff}
.slip{font:14px/1.4 system-ui,sans-serif;color:#111}.slip h1{margin-bottom:0}.slip table{width:100%;border-collapse:collapse;margin:8px 0 16px}.slip th,.slip td{text-align:left;padding:6px 4px;border-bottom:1px solid #ddd}.slip td+td,.slip th+th{text-align:right}.slip .total{font-size:18px;font-weight:700}
</style></head><body><div class="slip">${body}</div></body></html>`;

export function invoiceHtml(i: Invoice): string {
  const credited = i.creditNotes.reduce((n, c) => n + c.totalSen, 0);
  const paid = i.payments.filter((p) => !p.undone).reduce((n, p) => n + p.sen, 0);
  return page(
    i.number ?? 'Draft invoice',
    `<p>${party(i.seller)}</p>
<h1>Invoice ${esc(i.number ?? '(draft)')}</h1>
<p>Date ${esc(i.issueDate ? formatDateDMY(i.issueDate) : '-')}<br>Due ${esc(i.dueDate ? formatDateDMY(i.dueDate) : '-')}${
      i.reference ? `<br>Reference ${esc(i.reference)}` : ''}</p>
<h3>Billed to</h3><p>${party(i.buyer)}</p>
${table(['Description', 'Qty', 'Price', 'SST', 'Amount'], i.lines.map((l) => [l.description, qtyText(l.qtyMilli), rm(l.unitPriceSen), l.taxed ? rm(l.sstSen) : '-', rm(l.amountSen)]))}
<p>Before SST ${esc(rm(i.subtotalSen))}<br>SST ${esc(rm(i.sstSen))}${i.sstRateBp ? ` (${i.sstRateBp / 100}%)` : ''}</p>
<p class="total">Total ${esc(rm(i.totalSen))}</p>
${i.status === 'cancelled' ? '<p class="total">CANCELLED</p>' : ''}
${credited ? `<p>Credit notes: -${esc(rm(credited))}</p>` : ''}${paid ? `<p>Paid: ${esc(rm(paid))}</p>` : ''}
${i.status === 'issued' ? `<p class="total">To pay ${esc(rm(i.owedSen))}</p>` : ''}
${i.note ? `<p>${esc(i.note)}</p>` : ''}
<p><small>${esc(E_INVOICE_NOTICE)}</small></p>`,
  );
}

export function statementHtml(s: Statement): string {
  return page(
    `Statement ${s.customer.name}`,
    `<p>${s.shop ? party(s.shop) : ''}</p>
<h1>Statement of account</h1>
<p>${esc(s.customer.name)}<br>${esc(s.customer.address)}<br>${esc(formatDateDMY(s.from))} to ${esc(formatDateDMY(s.to))}</p>
<p>Brought forward ${esc(rm(s.openingSen))}</p>
${table(['Date', 'What', 'Number', 'Charged', 'Paid or credited', 'Balance'], s.rows.map((r) => [formatDateDMY(r.date), r.what, r.ref, r.chargeSen ? rm(r.chargeSen) : '', r.creditSen ? rm(r.creditSen) : '', rm(r.balanceSen)]))}
<p class="total">${s.closingSen < 0 ? `In your favour ${esc(rm(-s.closingSen))}` : `Balance to pay ${esc(rm(s.closingSen))}`}</p>
<h3>Unpaid on ${esc(formatDateDMY(s.to))}</h3>
${table(['How late', 'Amount'], AGING_LABELS.map(([k, label]) => [label, rm(s.aging[k])]))}
${s.advanceSen ? `<p>Paid in advance, not yet used: ${esc(rm(s.advanceSen))}</p>` : ''}`,
  );
}

/** A message to copy or share. Nothing is sent from here. */
export function reminderText(name: string, shopName: string, owed: Array<{ number: string | null; dueDate: string | null; owedSen: number }>): string {
  const lines = owed.filter((i) => i.owedSen > 0).map((i) => `${i.number}: ${rm(i.owedSen)}${i.dueDate ? `, due ${formatDateDMY(i.dueDate)}` : ''}`);
  const total = owed.reduce((n, i) => n + i.owedSen, 0);
  return [`Hello ${name},`, '', 'This is a friendly reminder of what is still unpaid:', ...lines, '', `Total: ${rm(total)}`,
          'If you have paid already, please send us the receipt. Thank you.', shopName].join('\n').trimEnd();
}

export const fileName = (title: string): string => `${title.replace(/[^\p{L}\p{N}]+/gu, '-').replace(/^-+|-+$/g, '') || 'document'}.html`;
