import type { IconName } from '../../../ui';

/**
 * The Bookkeeping menu: a few plain areas, each with its screens. The screens keep their own addresses.
 */
export type Tone = 'teal' | 'blue' | 'purple' | 'amber' | 'green' | 'red';
export interface BooksScreen {
  path: string;
  label: string;
  about: string;
  icon: IconName;
  tone: Tone;
  /** When a shop would open it: shown for the screens whose use is not plain from the name. */
  when?: string;
}
export interface BooksGroup { title?: string; screens: BooksScreen[] }
export interface BooksArea { path: string; label: string; about: string; groups: BooksGroup[]; screens: BooksScreen[] }

const area = (path: string, label: string, about: string, groups: BooksGroup[]): BooksArea => ({ path, label, about, groups, screens: groups.flatMap((g) => g.screens) });

export const BOOKS_AREAS: BooksArea[] = [
  area('/books/out', 'Money out', 'What you spend, and what you still owe.', [{ screens: [
    { path: '/books/expenses', label: 'Expenses', about: 'Rent, wages and everything else you pay for, with a photo of the receipt.', icon: 'cash', tone: 'amber' },
    { path: '/books/bills', label: 'Supplier bills', about: 'Enter a bill from a supplier and approve it.', icon: 'history', tone: 'blue' },
    { path: '/books/pay', label: 'Pay suppliers', about: 'See what is due, and record what you paid.', icon: 'check', tone: 'green' },
    { path: '/books/statements', label: 'Supplier statements', about: 'Check a supplier\'s statement against your bills.', icon: 'search', tone: 'purple' },
  ] }]),
  area('/books/in', 'Money in', 'Customers who buy now and pay later.', [{ screens: [
    { path: '/books/customers', label: 'Customers on account', about: 'Invoices, payments received, and who still owes you.', icon: 'staff', tone: 'blue' },
  ] }]),
  area('/books/banking', 'Bank and cash', 'Your sales are recorded for you, but TenzPOS cannot see money leave the shop or reach your bank. This is where you tell it.', [{ screens: [
    { path: '/books/money', label: 'Bank and petty cash', about: 'Your bank accounts, and money moved between them and the shop.', when: 'You take the day\'s cash to the bank, put your own money in, or card money arrives.', icon: 'cash', tone: 'green' },
    { path: '/books/drawer', label: 'Drawer money to explain', about: 'Say what cash taken out of or put into the till was for.', when: 'A cashier took RM 50 for ice, or the drawer was short at closing.', icon: 'help', tone: 'amber' },
    { path: '/books/bank-check', label: 'Check the bank', about: 'Upload a bank statement and match it with your records.', when: 'Once a month, to find a missing payment or a bank fee.', icon: 'search', tone: 'blue' },
    { path: '/books/cashbook', label: 'Cash book', about: 'Every line in and out, with the balance. Print it or save it.', when: 'Your accountant or a partner asks where the money went.', icon: 'book', tone: 'purple' },
  ] }]),
  area('/books/reports', 'Reports and setup', 'How the business is doing, what your accountant needs, and finishing a month or year.', [
    { title: 'Reports', screens: [
      { path: '/books/profit', label: 'Profit and balance', about: 'What you made, what you own and owe, and where the cash went.', icon: 'sales', tone: 'blue' },
      { path: '/books/sst', label: 'SST summary', about: 'The figures for your SST return.', icon: 'vouchers', tone: 'purple' },
      { path: '/books/export', label: 'For your accountant', about: 'Everything in Excel or CSV, with the bill photos.', icon: 'download', tone: 'green' },
    ] },
    { title: 'Finish a month or year', screens: [
      { path: '/books/check', label: 'Check the books', about: 'The books against your sales reports.', icon: 'check', tone: 'green' },
      { path: '/books/months', label: 'Months and year', about: 'Lock a finished month, and set your financial year.', icon: 'lock', tone: 'amber' },
      { path: '/books/year-end', label: 'Year end', about: 'Close a finished financial year.', icon: 'calendar', tone: 'red' },
    ] },
    { title: 'Set up', screens: [
      { path: '/books/opening', label: 'Opening balances', about: 'What you had and owed on the first day.', icon: 'key', tone: 'teal' },
      { path: '/books/accounts', label: 'Accounts', about: 'The list of accounts and what went into each.', icon: 'catalog', tone: 'blue' },
      { path: '/books/assets', label: 'Equipment and vehicles', about: 'Big things you bought, and how they lose value.', icon: 'stock', tone: 'purple' },
    ] },
  ]),
];

/** The area a screen (or the area's own page) belongs to. */
export const areaOf = (path: string | undefined): BooksArea | undefined =>
  BOOKS_AREAS.find((a) => a.path === path || a.screens.some((s) => s.path === path));
