// Asking the browser to keep the shop's data. A browser may otherwise remove a website's data when the disk runs low.

import { deviceWord } from '../counter/native/platform';

export { askToKeep, isKept, onKeptChange } from '../shared/persist';

export const CLEARING_DELETES_SHOP =
  'Never clear this browser’s browsing data or site data for TenzPOS: that deletes your shop.';
export const MAY_DELETE =
  'Your browser may delete your shop’s data if your computer runs low on space. Turn on backup.';

const apple = (): string | null => (['iPad', 'iPhone'] as string[]).includes(deviceWord()) ? deviceWord() : null;

/** What the owner must never do, in the words of the device. */
export const deletesShop = (): string =>
  apple() ? `Never remove the TenzPOS icon from this ${apple()}, or clear Safari’s website data: that deletes your shop.` : CLEARING_DELETES_SHOP;
export const mayDelete = (): string =>
  apple() ? `Your ${apple()} may delete your shop’s data if it runs low on space. Turn on backup.` : MAY_DELETE;
