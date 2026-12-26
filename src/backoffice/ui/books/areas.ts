/**
 * The Bookkeeping menu: a few plain areas, each with its screens. The screens keep their own addresses.
 */
export interface BooksScreen { path: string; label: string; about: string }
export interface BooksArea { path: string; label: string; about: string; screens: BooksScreen[] }

export const BOOKS_AREAS: BooksArea[] = [
  { path: '/books/out', label: 'Money out', about: 'What you spend, and what you still owe.', screens: [
    { path: '/books/expenses', label: 'Expenses', about: 'Rent, wages and everything else you pay for, with a photo of the receipt.' },
    { path: '/books/bills', label: 'Supplier bills', about: 'Enter a bill from a supplier and approve it.' },
    { path: '/books/pay', label: 'Pay suppliers', about: 'See what is due, and record what you paid.' },
    { path: '/books/statements', label: 'Supplier statements', about: 'Check a supplier\'s statement against your bills.' },
  ] },
  { path: '/books/in', label: 'Money in', about: 'Customers who buy now and pay later.', screens: [
    { path: '/books/customers', label: 'Customers on account', about: 'Invoices, payments received, and who still owes you.' },
  ] },
  { path: '/books/banking', label: 'Bank and cash', about: 'Where your money is, and whether the bank agrees.', screens: [
    { path: '/books/drawer', label: 'Drawer money to explain', about: 'Say what cash taken out or put into the till was for.' },
    { path: '/books/money', label: 'Bank and petty cash', about: 'Your accounts, banking a shift\'s cash, card money, money moved.' },
    { path: '/books/bank-check', label: 'Check the bank', about: 'Upload a bank statement and match it with the books.' },
    { path: '/books/cashbook', label: 'Cash book', about: 'Every line in and out, with the balance. Print it or save it.' },
  ] },
  { path: '/books/reports', label: 'Reports and setup', about: 'How the business is doing, what your accountant needs, and finishing a month or year.', screens: [
    { path: '/books/profit', label: 'Profit and balance', about: 'What you made, what you own and owe, and where the cash went.' },
    { path: '/books/sst', label: 'SST summary', about: 'The figures for your SST return.' },
    { path: '/books/export', label: 'For your accountant', about: 'Everything in Excel or CSV, with the bill photos.' },
    { path: '/books/assets', label: 'Equipment and vehicles', about: 'Big things you bought, and how they lose value.' },
    { path: '/books/check', label: 'Check the books', about: 'The books against your sales reports.' },
    { path: '/books/months', label: 'Months and year', about: 'Lock a finished month, and set your financial year.' },
    { path: '/books/year-end', label: 'Year end', about: 'Close a finished financial year.' },
    { path: '/books/opening', label: 'Opening balances', about: 'What you had and owed on the first day.' },
    { path: '/books/accounts', label: 'Accounts', about: 'The list of accounts and what went into each.' },
  ] },
];

/** The area a screen (or the area's own page) belongs to. */
export const areaOf = (path: string | undefined): BooksArea | undefined =>
  BOOKS_AREAS.find((a) => a.path === path || a.screens.some((s) => s.path === path));
