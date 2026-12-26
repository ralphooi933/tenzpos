// What is sold, and for how much (owner's prices, 2026-12-24). The database holds the same list in app.billing_products
// (tests/server/billing-yearly.test.ts keeps the two equal); the back office and the landing page read this file.

export type Product = 'event' | 'starter' | 'pro' | 'books' | 'books_plus';
export type Family = 'hosting' | 'books';
export type PayMethod = 'card' | 'bank';

export interface CatalogEntry {
  family: Family;
  /** Sen, for one period: a year, or 30 days for the Event pass. */
  amountSen: number;
  name: string;
}

export const CATALOG: Record<Product, CatalogEntry> = {
  event: { family: 'hosting', amountSen: 2_000, name: 'Event pass, 30 days' },
  starter: { family: 'hosting', amountSen: 34_800, name: 'Hosted Starter, 1 year' },
  pro: { family: 'hosting', amountSen: 70_800, name: 'Hosted Pro, 1 year' },
  books: { family: 'books', amountSen: 22_800, name: 'Bookkeeping (1,000 photos), 1 year' },
  books_plus: { family: 'books', amountSen: 46_800, name: 'Bookkeeping Plus (5,000 photos), 1 year' },
};

export const PLAN_LIMITS = {
  starter: { outlets: 1, devices: 2 },
  pro: { outlets: 3, devices: 6 },
} as const;

export const PHOTOS = { books: 1_000, books_plus: 5_000 } as const;
export const TRIAL_DAYS = 14;

export const isProduct = (v: unknown): v is Product => typeof v === 'string' && Object.hasOwn(CATALOG, v);

/** RM348, or RM12.50 when there are sen. */
export const ringgit = (sen: number): string => `RM${sen % 100 === 0 ? (sen / 100).toLocaleString('en-MY') : (sen / 100).toFixed(2)}`;
