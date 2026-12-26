import type { PrintLanguage } from '../../domain';
import type { Deps } from '../services/deps';

const META_KEY = 'printLanguage';

/** "Print in my language", a setting of this tablet. Anything unknown is Auto. */
export async function loadPrintLanguage(deps: Deps): Promise<PrintLanguage> {
  const v = (await deps.db.meta.get(META_KEY))?.value;
  return v === 'image' || v === 'text' ? v : 'auto';
}

export async function savePrintLanguage(deps: Deps, language: PrintLanguage): Promise<void> {
  await deps.db.meta.put({ key: META_KEY, value: language });
}
