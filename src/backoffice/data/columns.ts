// Columns the API roles may read. A few tables hold a server-only column (a salt, a hash): the database grants the signed-in
// back office every column except that one, so `select *` and `returning *` would be refused. The gateways ask this list
// instead. A server test (tests/server/sync-columns.test.ts) fails when a table gains a column that is not listed here.

export const READABLE_COLUMNS: Readonly<Record<string, readonly string[]>> = {
  loyalty_settings: ['id', 'shop_id', 'enabled', 'earn_points_per_rm', 'redeem_points_per_rm', 'min_redeem_points', 'expiry_months', 'updated_at'],
  members: [
    'id', 'shop_id', 'phone', 'phone_mask', 'name', 'email', 'birthday', 'notes', 'tier_id', 'points_balance', 'credit_balance_sen',
    'lifetime_spend_sen', 'joined_on', 'marketing_consent', 'active', 'device_id', 'created_at', 'updated_at',
  ],
};

/** The columns to select for a table: its readable list, or `*`. */
export function selectColumns(table: string): string {
  const cols = READABLE_COLUMNS[table];
  return cols ? cols.join(', ') : '*';
}
