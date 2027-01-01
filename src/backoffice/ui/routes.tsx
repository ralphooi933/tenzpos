import type { JSX } from 'react';
import type { IconName } from '../../ui';
import type { Permission } from '../../domain/permissions';
import type { Feature } from '../../shared/mode';
import { useBoDeps } from './BoDepsContext';
import { Bills } from './books/Bills';
import { BooksHub } from './books/BooksHub';
import { PaySuppliers } from './books/PaySuppliers';
import { SupplierStatements } from './books/SupplierStatements';
import { ArCustomers } from './books/ArCustomers';
import { BooksAccounts } from './books/BooksAccounts';
import { BankCheckScreen } from './books/BankCheck';
import { CashBookScreen } from './books/CashBook';
import { DrawerCash } from './books/DrawerCash';
import { EventProfitScreen } from './books/EventProfit';
import { Expenses } from './books/Expenses';
import { MoneyPots } from './books/MoneyPots';
import { BooksCheck } from './books/BooksCheck';
import { BooksMonths } from './books/BooksMonths';
import { BooksOpening } from './books/BooksOpening';
import { BooksOverview } from './books/BooksOverview';
import { AccountantExport } from './books/AccountantExport';
import { Assets } from './books/Assets';
import { Sst } from './books/Sst';
import { Statements } from './books/Statements';
import { YearEnd } from './books/YearEnd';
import { AuditLog } from './screens/AuditLog';
import { Billing } from './screens/Billing';
import { Catalog } from './screens/Catalog';
import { Dashboard } from './screens/Dashboard';
import { DeleteShop } from './screens/DeleteShop';
import { Devices } from './screens/Devices';
import { Einvoice } from './screens/Einvoice';
import { Export } from './screens/Export';
import { History } from './screens/History';
import { IngredientUsage } from './screens/IngredientUsage';
import { Ingredients } from './screens/Ingredients';
import { Loyalty } from './screens/Loyalty';
import { Members } from './screens/Members';
import { Outlets } from './screens/Outlets';
import { Tables } from './screens/Tables';
import { Kitchen } from './screens/Kitchen';
import { PaymentTypes } from './screens/PaymentTypes';
import { Preorders } from './screens/Preorders';
import { Promotions } from './screens/Promotions';
import { Recipes } from './screens/Recipes';
import { Reports } from './screens/Reports';
import { Reservations } from './screens/Reservations';
import { PurchaseOrders } from './screens/PurchaseOrders';
import { QrOrdering } from './screens/QrOrdering';
import { Roles } from './screens/Roles';
import { Sales } from './screens/Sales';
import { Settings } from './screens/Settings';
import { Shifts } from './screens/Shifts';
import { Staff } from './screens/Staff';
import { Stock } from './screens/Stock';
import { StockTakes } from './screens/StockTakes';
import { Suppliers } from './screens/Suppliers';
import { Team } from './screens/Team';
import { Transfers } from './screens/Transfers';
import { Vouchers } from './screens/Vouchers';
// EVENT:
import { eventFeaturesEnabled } from '../../shared/eventFlag';
import { EventScreen } from './event/EventScreen';
import { EventReport } from './event/EventReport';

export interface BoRoute {
  path: string;
  label: string;
  element: () => JSX.Element;
  /** The screen saves changes: it is disabled while the shop is read-only (lapsed). */
  writes?: boolean;
  /** The back-office permission the screen needs. A manager limited to a role without it does not see the screen. */
  permission?: Permission;
  /** Only a shop with more than one outlet has the screen (the sidebar hides it otherwise). */
  multiOutlet?: boolean;
  /** The screen reads or writes per outlet: it is not shown until the shop's outlets have loaded (a failed load must not look like one outlet). */
  outletScoped?: boolean;
  /** Shown only when the app's edition and run mode have it (src/shared/mode.ts). */
  feature?: Feature;
  /** Only a shop kept on this device has the page (SoloHooks.page draws it). */
  device?: boolean;
  /** EVENT: the screen exists only while this says so (not in the sidebar, not reachable by its path). */
  when?: () => boolean;
}

function DevicePage({ path }: { path: string }) {
  return <>{useBoDeps().solo?.page(path)}</>;
}

/** Every screen; the first entry is the landing page. */
export const ROUTES: BoRoute[] = [
  { path: '/dashboard', label: 'Home', element: Dashboard, permission: 'reports', outletScoped: true },
  { path: '/reports', label: 'Reports', element: () => <Reports />, permission: 'reports', outletScoped: true },
  { path: '/catalog', label: 'Items', element: Catalog, writes: true, permission: 'catalog' },
  { path: '/promotions', label: 'Promotions', element: Promotions, writes: true, permission: 'promotions' },
  { path: '/promotions/vouchers', feature: 'vouchers', label: 'Vouchers', element: Vouchers, writes: true, permission: 'promotions' },
  // Not flagged `writes`: a lapsed shop can still read and export its members; the screen switches its saving off.
  { path: '/members', feature: 'members', label: 'Members', element: () => <Members />, permission: 'members' },
  { path: '/members/loyalty', feature: 'members', label: 'Loyalty', element: Loyalty, writes: true, permission: 'members' },
  { path: '/stock', label: 'Stock', element: Stock, writes: true, permission: 'stock', outletScoped: true },
  { path: '/stock/transfers', feature: 'outlets', label: 'Transfers', element: () => <Transfers />, writes: true, permission: 'stock', multiOutlet: true, outletScoped: true },
  { path: '/stock/ingredients', feature: 'recipes', label: 'Ingredients', element: Ingredients, writes: true, permission: 'stock', outletScoped: true },
  { path: '/stock/ingredient-usage', feature: 'recipes', label: 'Ingredient usage', element: () => <IngredientUsage />, permission: 'reports', outletScoped: true },
  { path: '/stock/recipes', feature: 'recipes', label: 'Recipes', element: Recipes, writes: true, permission: 'catalog' },
  { path: '/stock/takes', feature: 'stockTakes', label: 'Stock-takes', element: () => <StockTakes />, writes: true, permission: 'stock', outletScoped: true },
  { path: '/purchasing', feature: 'purchasing', label: 'Purchase orders', element: () => <PurchaseOrders />, writes: true, permission: 'purchasing', outletScoped: true },
  { path: '/purchasing/suppliers', feature: 'purchasing', label: 'Suppliers', element: Suppliers, writes: true, permission: 'purchasing' },
  { path: '/purchasing/bills', feature: 'purchasing', label: 'Supplier bills', element: () => <Bills />, permission: 'purchasing' },
  { path: '/preorders', label: 'Pre-orders', element: Preorders, writes: true, permission: 'edit_preorders', outletScoped: true },
  { path: '/reservations', feature: 'reservations', label: 'Reservations', element: Reservations, writes: true, permission: 'reservations', outletScoped: true },
  { path: '/sales', label: 'Receipts', element: Sales, permission: 'reports', outletScoped: true },
  // Not flagged `writes`: a lapsed shop can still export; the screen itself switches its saving off.
  { path: '/einvoice', feature: 'einvoice', label: 'E-invoice', element: () => <Einvoice />, permission: 'einvoice', outletScoped: true },
  // Not flagged `writes`: a lapsed shop can still read its books; the screens switch their saving off.
  { path: '/books', label: 'Overview', element: () => <BooksOverview />, permission: 'bookkeeping' },
  // The areas of the menu (books/areas.ts).
  { path: '/books/out', label: 'Money out', element: () => <BooksHub path="/books/out" />, permission: 'bookkeeping' },
  { path: '/books/in', label: 'Money in', element: () => <BooksHub path="/books/in" />, permission: 'bookkeeping' },
  { path: '/books/banking', label: 'Bank and cash', element: () => <BooksHub path="/books/banking" />, permission: 'bookkeeping' },
  { path: '/books/reports', label: 'Reports and setup', element: () => <BooksHub path="/books/reports" />, permission: 'bookkeeping' },
  { path: '/books/check', label: 'Check the books', element: () => <BooksCheck />, permission: 'bookkeeping' },
  { path: '/books/accounts', label: 'Accounts', element: () => <BooksAccounts />, permission: 'bookkeeping' },
  { path: '/books/months', label: 'Months and year', element: () => <BooksMonths />, permission: 'bookkeeping' },
  { path: '/books/opening', label: 'Opening balances', element: () => <BooksOpening />, permission: 'bookkeeping' },
  { path: '/books/bills', label: 'Supplier bills', element: () => <Bills />, permission: 'bookkeeping' },
  { path: '/books/pay', label: 'Pay suppliers', element: () => <PaySuppliers />, permission: 'bookkeeping' },
  { path: '/books/statements', label: 'Supplier statements', element: () => <SupplierStatements />, permission: 'bookkeeping' },
  { path: '/books/customers', label: 'Customers on account', element: () => <ArCustomers />, permission: 'bookkeeping' },
  // Bank, cash and expenses.
  { path: '/books/expenses', label: 'Expenses', element: () => <Expenses />, permission: 'bookkeeping' },
  { path: '/books/drawer', label: 'Drawer money to explain', element: () => <DrawerCash />, permission: 'bookkeeping' },
  { path: '/books/money', label: 'Bank and petty cash', element: () => <MoneyPots />, permission: 'bookkeeping' },
  { path: '/books/bank-check', label: 'Check the bank', element: () => <BankCheckScreen />, permission: 'bookkeeping' },
  { path: '/books/cashbook', label: 'Cash book', element: () => <CashBookScreen />, permission: 'bookkeeping' },
  { path: '/books/profit', label: 'Profit and balance', element: () => <Statements />, permission: 'bookkeeping' },
  { path: '/books/assets', label: 'Equipment and vehicles', element: () => <Assets />, permission: 'bookkeeping' },
  { path: '/books/year-end', label: 'Year end', element: () => <YearEnd />, permission: 'bookkeeping' },
  { path: '/books/sst', label: 'SST summary', element: () => <Sst />, permission: 'bookkeeping' },
  { path: '/books/export', label: 'For your accountant', element: () => <AccountantExport />, permission: 'bookkeeping' },
  // Not flagged `writes`: a lapsed shop can still switch someone off or cut a tablet off; these screens disable the rest.
  { path: '/staff', label: 'Staff', element: Staff, permission: 'staff' },
  { path: '/staff/shifts', label: 'Shifts', element: Shifts, permission: 'reports', outletScoped: true },
  { path: '/export', label: 'Export', element: Export, permission: 'reports', outletScoped: true },
  { path: '/devices', feature: 'devices', label: 'Devices', element: Devices, permission: 'settings', outletScoped: true },
  { path: '/staff/roles', feature: 'customRoles', label: 'Roles', element: Roles, writes: true, permission: 'staff' },
  { path: '/team', feature: 'team', label: 'Team', element: Team, permission: 'staff' },
  { path: '/audit', feature: 'auditLog', label: 'Activity log', element: AuditLog },
  { path: '/billing', feature: 'billing', label: 'Billing', element: Billing },
  { path: '/settings', label: 'Settings', element: Settings, writes: true, permission: 'settings' },
  { path: '/settings/outlets', feature: 'outlets', label: 'Outlets', element: Outlets, writes: true, permission: 'settings' },
  { path: '/settings/tables', feature: 'tables', label: 'Tables', element: Tables, writes: true, permission: 'settings' },
  { path: '/settings/kitchen', label: 'Kitchen', element: Kitchen, writes: true, permission: 'settings' },
  { path: '/settings/qr', feature: 'qrOrdering', label: 'QR ordering', element: QrOrdering, writes: true, permission: 'settings', outletScoped: true },
  { path: '/settings/payment-types', label: 'Payment types', element: PaymentTypes, writes: true, permission: 'settings' },
  { path: '/settings/printer', device: true, label: 'Receipt printer', element: () => <DevicePage path="/settings/printer" /> },
  { path: '/settings/backup', device: true, label: 'Backup', element: () => <DevicePage path="/settings/backup" /> },
  { path: '/history', label: 'Delete history', element: History, writes: true, permission: 'settings' },
  // EVENT:
  { path: '/event', label: 'My event', element: () => <EventScreen />, writes: true, permission: 'settings', when: eventFeaturesEnabled },
  { path: '/event/counts', device: true, label: 'How many I brought', element: () => <DevicePage path="/event/counts" />, when: eventFeaturesEnabled },
  // Reading only: a lapsed shop keeps its event figures.
  { path: '/event/report', label: 'Event report', element: () => <EventReport />, permission: 'reports', when: eventFeaturesEnabled },
  { path: '/event/profit', label: 'Event profit', element: () => <EventProfitScreen />, permission: 'bookkeeping', when: eventFeaturesEnabled },
  // Not flagged `writes`: leaving must work for a lapsed shop. The server allows the owner only.
  { path: '/delete-shop', label: 'Delete my shop', element: () => <DeleteShop />, feature: 'serverLink' },
];

/** Old paths that still work: they send you to the new one. */
export const REDIRECTS: Record<string, string> = {
  '/vouchers': '/promotions/vouchers',
  '/promotions/campaigns': '/promotions',
  '/shifts': '/staff/shifts',
};

/** A sidebar entry: a plain link, or a group of links that opens and closes. */
export type NavEntry =
  | { label: string; path: string; icon: IconName }
  | { label: string; children: string[]; icon: IconName };

/** Few enough to read at a glance: what a person looks for first, then where it is. */
export const NAV: NavEntry[] = [
  { label: 'Home', path: '/dashboard', icon: 'home' },
  { label: 'Sales', children: ['/sales', '/reports', '/staff/shifts', '/export'], icon: 'sales' },
  { label: 'Menu', children: ['/catalog', '/stock/recipes'], icon: 'catalog' },
  { label: 'Stock', children: ['/stock', '/stock/ingredients', '/stock/ingredient-usage', '/stock/takes', '/stock/transfers', '/purchasing', '/purchasing/suppliers', '/purchasing/bills'], icon: 'stock' },
  { label: 'Customers', children: ['/members', '/members/loyalty', '/promotions', '/promotions/vouchers', '/preorders', '/reservations'], icon: 'heart' },
  { label: 'Staff', children: ['/staff', '/staff/roles', '/team', '/audit'], icon: 'staff' },
  { label: 'Bookkeeping', children: ['/books', '/books/out', '/books/in', '/books/banking', '/books/reports', '/einvoice'], icon: 'book' },
  // EVENT:
  { label: 'Event', children: ['/event', '/event/counts', '/event/report', '/event/profit'], icon: 'calendar' },
  { label: 'Settings', children: ['/settings', '/settings/printer', '/settings/backup', '/settings/outlets', '/settings/tables', '/settings/qr', '/settings/kitchen', '/settings/payment-types', '/devices', '/billing', '/history', '/delete-shop'], icon: 'settings' },
];
