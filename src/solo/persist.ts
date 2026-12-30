// Asking the browser to keep the shop's data. A browser may otherwise remove a website's data when the disk runs low.

export { askToKeep, isKept, onKeptChange } from '../shared/persist';

export const CLEARING_DELETES_SHOP =
  'Never clear this browser’s browsing data or site data for TenzPOS: that deletes your shop.';
export const MAY_DELETE =
  'Your browser may delete your shop’s data if your computer runs low on space. Turn on backup.';
