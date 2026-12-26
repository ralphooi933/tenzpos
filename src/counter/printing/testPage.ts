import type { ReceiptRow, Encode } from '../../domain';
import { centre, row } from '../../domain';
import type { Deps } from '../services/deps';

/** Shown when the catalogue has no names in another script, so the owner still sees that the printer can do it. */
export const SAMPLE_LANGUAGES = ['中文 面包', 'தமிழ் ரொட்டி', 'العربية خبز'];
const ADDRESS_OF_QR = 'TenzPOS printer test';

/** Printed exactly as typed, wider than 58 mm paper when 48: a 58 mm printer wraps the second one. */
const ruler = (n: number): string => '1234567890'.repeat(5).slice(0, n);

/** Names from the shop that the printer font cannot show, else the fixed samples. At most three. */
async function sampleNames(deps: Deps): Promise<string[]> {
  const [items, variants] = await Promise.all([deps.db.items.limit(200).toArray(), deps.db.variants.limit(200).toArray()]);
  const names = [...items, ...variants]
    .flatMap((x) => {
      const o = x as { name?: string; nameAlt?: string };
      return [o.name, o.nameAlt];
    })
    .filter((n): n is string => !!n && /[^\x20-\x7eÀ-ÿ]/.test(n));
  return names.length > 0 ? [...new Set(names)].slice(0, 3) : SAMPLE_LANGUAGES;
}

/**
 * The setup test page: two rulers, a sample in the shop's language with a price column, and a QR code. The rulers find a
 * thermal printer's paper width, so an office printer's page leaves them out.
 */
export async function setupTestRows(deps: Deps, o: { rulers: boolean } = { rulers: true }): Promise<(encode?: Encode) => ReceiptRow[]> {
  const [settings, names] = await Promise.all([deps.db.settings.get('settings'), sampleNames(deps)]);
  return (encode) => {
    // Without an encoder (Text only, or nothing to draw with) the printer's own font turns what it cannot show into ?.
    const text: Encode = encode ?? ((s) => s);
    const plain = (t: string): ReceiptRow => ({ text: t });
    return [
      ...centre('PRINTER TEST', 32).map((t) => ({ text: t, bold: true })),
      ...(settings?.businessName ? centre(text(settings.businessName), 32).map(plain) : []),
      ...(o.rulers
        ? [plain('58 mm ruler:'), { text: ruler(32), plain: true }, plain('80 mm ruler:'), { text: ruler(48), plain: true }]
        : []),
      plain('-'.repeat(32)),
      ...names.flatMap((n, i) => row(text(n), `${i + 1}.50`, 32).map(plain)),
      plain('-'.repeat(32)),
      { text: '', kind: 'qr' as const, qr: ADDRESS_OF_QR },
    ];
  };
}
