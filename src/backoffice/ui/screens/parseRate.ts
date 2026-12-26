import { parsePercentBp } from '../../format';

/** "0" and "0%" are a real rate (SST on at nothing); parsePercentBp starts at 0.01%. */
export function parseRate(text: string): number | null {
  const t = text.trim().replace(/\s*%$/, '').trim();
  if (/^0+(\.0{1,2})?$/.test(t)) return 0;
  return parsePercentBp(text);
}
