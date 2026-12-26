import { describe, expect, it } from 'vitest';
import {
  billRowsForPrinter, createTextEncoder, depositRowsForPrinter, encodeReceipt, orderSlipRowsForPrinter, receiptRowsForPrinter, toPrinterAscii,
  type ReceiptRow,
} from '../../../src/domain';
import { slipHtml } from '../../../src/counter/printing/systemHtml';

/* Attack: every text a person can type, carrying printer commands and HTML, through the thermal bytes and the printed page. */

const EVIL = [
  '\x1bp\x00\x19\xfa', '\x1dV\x00', '\x10\x14\x01\x00\x01', '\x1b@\x1dV\x01', 'a\nb\r\tc\x00d\x7f\x9b', '\u2028\u202e\ufeff\uE000\uF8FF\uE123',
  '<script>alert(1)</script>', '"><img src=x onerror=alert(1)>', "' onmouseover='x", '</style><script>1</script>', '&lt;b&gt;', '麵包\x1bp\x00', 'مرحبا\x1dV\x00',
  '<'.repeat(400), '\x1b'.repeat(400), '\ud800', '👩‍👩‍👧'.repeat(30),
];

/** Reads the bytes as a strict printer would: only the commands a slip may hold. */
function parse(b: Uint8Array): { cuts: number; kicks: number } {
  let i = 0;
  const out = { cuts: 0, kicks: 0 };
  while (i < b.length) {
    const c = b[i]!;
    if (c === 0x0a || (c >= 0x20 && c <= 0x7e)) i++;
    else if (c === 0x1b && b[i + 1] === 0x40) i += 2;
    else if (c === 0x1b && [0x74, 0x52, 0x45, 0x61, 0x64].includes(b[i + 1]!)) i += 3;
    else if (c === 0x1b && b[i + 1] === 0x70) (out.kicks++, (i += 5));
    else if (c === 0x1d && b[i + 1] === 0x21) i += 3;
    else if (c === 0x1d && b[i + 1] === 0x56) (out.cuts++, (i += 3));
    else if (c === 0x1d && b[i + 1] === 0x28 && b[i + 2] === 0x6b) i += 5 + b[i + 3]! + b[i + 4]! * 256;
    else throw new Error(`byte ${c.toString(16)} at ${i}`);
  }
  if (i !== b.length) throw new Error('ran past the end');
  return out;
}

const at = '2026-11-20T01:00:00.000Z';
function slips(e: string, encode?: (s: string) => string, width: 32 | 48 = 32): ReceiptRow[][] {
  return [
    receiptRowsForPrinter(
      {
        businessName: e, outletName: e, ssmNo: e, address: e, phone: e, sstNo: e, footerMessage: e, receiptNo: e, createdAt: at, staffName: e,
        paymentMethod: 'x', paymentName: e, paymentKind: 'cash',
        lines: [{ name: e, nameAlt: e, sku: e, qty: 1, grossSen: 100, discountSen: 0, addons: [{ name: e, priceSen: 1 }] }],
        subtotalSen: 100, discountSen: 0, sstSen: 0, orderType: e, queueNo: e, roundingAdjustmentSen: 0, totalSen: 100, tenderedSen: 100, changeSen: 0,
        paymentRef: e, isReprint: false, qrText: e.slice(0, 40),
        loyalty: { memberName: e, tierName: e, pointsEarned: 1, pointsRedeemed: 0, pointsBalance: 1, creditUsedSen: 0, creditBalanceSen: 0 },
      } as never,
      width, encode,
    ),
    orderSlipRowsForPrinter({ businessName: e, customerName: e, phone: e, pickupAt: at, notes: e, createdAt: at, staffName: e, lines: [{ name: e, qty: 1, addons: [e] }], dueSen: 100 }, width, encode),
    depositRowsForPrinter({ businessName: e, outletName: e, receiptNo: e, createdAt: at, staffName: e, customerName: e, partySize: 2, reservedAt: at, amountSen: 100, paymentName: e, paymentRef: e }, width, encode),
    billRowsForPrinter({ businessName: e, tableName: e, createdAt: at, staffName: e, lines: [{ name: e, qty: 1, grossSen: 100, amountSen: 100, addons: [e] }], subtotalSen: 100, discountSen: 0, sstSen: 0, serviceChargeSen: 0, roundingAdjustmentSen: 0, totalSen: 100 } as never, width, encode),
  ];
}

describe('hostile text on slips', () => {
  it('HELD no field can put a cut, a drawer pulse or any other command in the bytes', () => {
    for (const e of EVIL) {
      for (const width of [32, 48] as const) {
        for (const rows of slips(e, undefined, width)) expect(parse(encodeReceipt(rows, { width, cut: 'full' }))).toEqual({ cuts: 1, kicks: 0 });
      }
    }
  });

  it('HELD no field can add an element, an attribute or a script to the printed page', () => {
    for (const e of EVIL) {
      const encoder = createTextEncoder(toPrinterAscii);
      for (const rows of slips(e, encoder.encode)) {
        const page = new DOMParser().parseFromString(slipHtml(rows, encoder, { width: 32, paper: 'a4', title: e, logoUrl: `https://x.test/${e}` }), 'text/html');
        const tags = new Set([...page.querySelectorAll('*')].map((x) => x.tagName.toLowerCase()));
        for (const t of ['html', 'head', 'meta', 'title', 'style', 'body', 'div', 'span', 'img', 'svg', 'path']) tags.delete(t);
        expect([...tags]).toEqual([]);
        for (const el of page.querySelectorAll('*')) for (const a of el.attributes) expect(a.name.startsWith('on')).toBe(false);
      }
    }
  });
});
