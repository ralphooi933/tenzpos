// The same new ids the server gives during a move (public import: app.import_text in 20261225500200), for the tablet's own
// records: every UUID becomes the first 32 hex characters of SHA-256(new shop id + old UUID), written as a UUID. So the
// counter's sales, open shift and cart history still match the server's rows after the switch.
const UUID = /[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}/g;

export async function sha256Hex(text: string): Promise<string> {
  const d = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return [...new Uint8Array(d)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

export async function newId(newShop: string, old: string): Promise<string> {
  const h = (await sha256Hex(newShop + old.toLowerCase())).slice(0, 32);
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}

/** Replaces every UUID in the text; `fixed` says what some of them become (the shop id itself). */
export async function remapText(newShop: string, text: string, fixed: Record<string, string> = {}): Promise<string> {
  const map = new Map(Object.entries(fixed));
  for (const found of new Set(text.match(UUID) ?? [])) if (!map.has(found)) map.set(found, await newId(newShop, found));
  return text.replace(UUID, (u) => map.get(u)!);
}
