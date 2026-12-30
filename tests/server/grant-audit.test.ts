import { describe, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import { addAuthUser, as, sharedServer } from './harness';
import { seedPushServer, markPaired } from './fixtures';

/*
 * Every function signature in public and app that anon or authenticated can EXECUTE is on this list: the client-facing RPCs and
 * the helpers row-level security calls. Anything else (service functions, billing, triggers, internal helpers) is not
 * callable by them. Adding a client-facing RPC means adding it here on purpose.
 */
const ALLOWED = [
  'public.bo_ar(jsonb)', 'public.bo_ar_write(jsonb)', // customer accounts (20261226003200)
  'public.accept_invites()',
  // Invitations and removing people (20261225600000).
  'public.my_invites()',
  'public.bo_move_claim(uuid,uuid)',
  'public.accept_invite(uuid)',
  'public.decline_invite(uuid)',
  'public.withdraw_invite(uuid,text)',
  'public.remove_member(uuid,uuid)',
  // Who the daily report may go to (20261225600300).
  'public.bo_report_recipients()',
  'public.bo_einvoice_buyer(text)',
  'public.bo_einvoice_buyer_save(jsonb)',
  'public.bo_einvoice_export(date,uuid,boolean)',
  'public.bo_einvoice_history()',
  'public.bo_einvoice_outlet_save(jsonb)',
  'public.bo_einvoice_preview(date,uuid)',
  'public.bo_einvoice_sales(date,text)',
  'public.bo_einvoice_settings()',
  'public.bo_einvoice_settings_save(jsonb)',
  'public.bo_reservations(jsonb)',
  'public.bo_save_reservation(jsonb)',
  'public.bo_reservation_action(jsonb)', 'public.bo_shift_deposits(text)',
  'public.bo_save_reservation_settings(jsonb)',
  'public.sync_push_reservation(jsonb)',
  'public.reservation_phone(jsonb)',
  'public.bo_report(text,date,date,uuid)',
  'public.bo_provision_kitchen(text,text)',
  'public.bo_qr_overview(jsonb)',
  'public.bo_qr_save_settings(jsonb)',
  'public.bo_qr_sold_out(jsonb)',
  'public.bo_qr_table(jsonb)',
  'public.qr_decide(jsonb)',
  'public.sync_qr_orders()',
  'public.bo_save_floor_area(jsonb)',
  'public.bo_save_kitchen_route(jsonb)',
  'public.bo_save_kitchen_station(jsonb)',
  'public.kitchen_ack_print(jsonb)',
  'public.kitchen_mark(jsonb)',
  'public.kitchen_state()',
  'public.sync_kitchen()',
  'public.bo_save_table(jsonb)',
  'public.order_merge(jsonb)',
  'public.order_move(jsonb)',
  'public.sync_floor()',
  'public.sync_push_order(jsonb)',
  'app.active_shop_id()',
  'app.has_bo_permission(text)',
  'app.admin_shop_ids()',
  'app.current_shop_ids()',
  'app.photo_path_writable(text)',
  'public.bo_adjust_stock(jsonb)',
  'public.bo_books(jsonb)',
  'public.bo_books_write(jsonb)',
  'public.bo_ap(jsonb)', 'public.bo_ap_write(jsonb)', 'public.bo_ap_photo(jsonb)', 'public.bill_counter_info(jsonb)', 'public.bill_counter_draft(jsonb)', 'public.bill_counter_photo(jsonb)',
  'public.bill_file_target(uuid)', 'public.bill_file_shop()', // photos kept as files (20261226007000)
  'public.bo_ap_photo_prune(jsonb)', 'public.bo_import_limits()', 'public.bo_import_photos(jsonb)', 'public.bo_import_photo(jsonb)', // 20261226010000
  'public.bo_money(jsonb)',
  'public.bo_money_write(jsonb)',
  'public.bo_reports(jsonb)', 'public.bo_reports_write(jsonb)', 'public.bo_books_export(jsonb)', // statements, assets, year end, export (20261226004200)
  'public.bo_campaign_analytics(text)',
  'public.bo_cancel_preorder(jsonb)',
  'public.bo_dashboard(date,date,text,text,uuid)',
  'public.bo_sales_series(date,date,text,text,text,text,text,uuid)',
  'public.bo_sales_summary(date,date,uuid)',
  'public.bo_search_sales(date,date,text,boolean,integer,integer,text,text,uuid)',
  'public.bo_move_device(text,uuid)',
  'public.bo_set_device_drawer(text,text)',
  'public.bo_save_outlet(jsonb)',
  'public.bo_billing_status()', 'public.bo_books_trial()', // yearly plans (20261226008100)
  'public.bo_set_default_outlet(uuid)',
  'public.bo_set_outlet_active(uuid,boolean)',
  'public.bo_audit_list(timestamp with time zone,timestamp with time zone,text,text,integer,integer)',
  'public.bo_count_sales_before(date)',
  'public.bo_create_preorder(jsonb)',
  'public.bo_export_deposits(timestamp with time zone,timestamp with time zone,uuid)',
  'public.bo_preorder_payment(text)',
  'public.bo_preorder_pricing()',
  'public.bo_shop_header()',
  'public.bo_stock_owners()',
  'public.bo_device_sync()',
  'public.bo_dashboard(date,date,text,text)',
  'public.bo_delete_history(jsonb)',
  'public.bo_edit_shift(jsonb)',
  'public.bo_expire_points()',
  'public.bo_import_items(jsonb)',
  'public.bo_ingredient_delete(uuid)',
  'public.bo_ingredient_move(jsonb)',
  'public.bo_ingredient_save(jsonb)',
  'public.bo_ingredient_usage(date,date,text)',
  'public.bo_list_devices()',
  'public.bo_my_permissions()',
  'public.bo_member_credit(jsonb)',
  'public.bo_member_points_adjust(jsonb)',
  'public.bo_members_summary(timestamp with time zone)',
  'public.member_lookup(text)',
  'public.bo_po_receive(jsonb)',
  'public.bo_po_save(jsonb)',
  'public.bo_po_transition(jsonb)',
  'public.bo_provision_device(text,text)',
  'public.bo_recipe_apply_cost(text)',
  'public.bo_recipe_delete(text)',
  'public.bo_recipe_save(jsonb)',
  'public.bo_sales_series(date,date,text,text,text,text,text)',
  'public.bo_sales_summary(date,date)',
  'public.bo_save_campaign(jsonb,jsonb)',
  'public.bo_set_audit_retention(integer)',
  'public.bo_supplier_delete(uuid)',
  'public.bo_supplier_save(jsonb)',
  'public.bo_transfer_cancel(jsonb)',
  'public.bo_transfer_receive(jsonb)',
  'public.bo_transfer_save(jsonb)',
  'public.bo_transfer_send(jsonb)',
  'public.bo_stocktake_cancel(jsonb)',
  'public.bo_stocktake_count(jsonb)',
  'public.bo_stocktake_get(jsonb)',
  'public.bo_stocktake_post(jsonb)',
  'public.bo_stocktake_save(jsonb)',
  'public.bo_set_member_role(uuid,uuid,text)',
  'public.bo_set_staff_role(text,text)',
  'public.bo_save_item(jsonb)',
  'public.bo_search_sales(date,date,text,boolean,integer,integer,text,text)',
  'public.bo_top_items(date,date,integer)',
  'public.bo_update_preorder(jsonb)',
  'public.bo_whoami()',
  'public.claim_first_owner(text,text,jsonb)',
  'public.create_shop(text)',
  'public.invite_member(uuid,text,text)',
  'public.is_owner()',
  'public.latest_app_release()',
  'public.list_members(uuid)',
  'public.provision_device(uuid,text)',
  'public.require_device()',
  'public.revoke_device(text)',
  'public.set_active_shop(uuid)',
  'public.sync_bootstrap()',
  'public.sync_push_audit(jsonb)',
  'public.sync_pull(bigint,integer)',
  'public.sync_push_cash(jsonb)',
  'public.sync_push_catalog_item(jsonb)',
  'public.sync_push_category_order(jsonb)',
  'public.sync_push_item_rename(jsonb)',
  'public.sync_push_member(jsonb)',
  'public.sync_push_member_topup(jsonb)',
  'public.sync_push_preorder(jsonb)',
  'public.sync_push_refund(jsonb)',
  'public.sync_push_sale(jsonb)',
  'public.sync_push_shift(jsonb)',
  'public.sync_push_stock(jsonb)',
  'public.sync_report(jsonb)',
  // Event edition (20261225200000).
  'public.sync_push_event(jsonb)',
  'public.bo_event(jsonb)',
  // Event sales and photo QR (20261225610000).
  'public.bo_event_sales(date,date)',
  'public.bo_event_owed()',
  'app.photo_qr_allowed(text,text)',
  'public.create_shop_accepting(text,text)',
  'public.bo_pair_start(uuid,text,text)',
  'public.bo_deletion_status()',
  'public.bo_request_shop_deletion(text)',
  'public.bo_cancel_shop_deletion()',
  'public.bo_erase_member(text)',
  // Moving a Solo shop to a server (20261225500200): the target shop's owner only.
  'public.bo_import_status()',
  'public.bo_import_start(jsonb)',
  'public.bo_import_chunk(jsonb)',
  'public.bo_import_commit(jsonb)',
  'public.bo_import_abort(jsonb)',
  // A shop that has already moved (20261225621000): the shop's owner only.
  'public.bo_import_moved(jsonb)',
  'public.bo_import_switched(jsonb)',
  'public.help_question(jsonb)', // unanswered help questions, no personal data (20261226009000)
].sort();

// The only things anyone on the internet may run (stage 5d, QR table ordering). Adding to this list opens the server further.
const PUBLIC_ALLOWED = ['public.qr_menu(text)', 'public.qr_order_status(text,text)', 'public.qr_place_order(jsonb)'];

/*
 * Everything a kitchen display login (app_users role 'kitchen') can use. Every other function above refuses it or gives it
 * nothing; the second test below calls each one as a kitchen login.
 */
const KITCHEN_ALLOWED = [
  'public.accept_invites()',
  'public.bo_report(text,date,date,uuid)', // [] for any tablet login
  'public.bo_whoami()', // says only 'device', with no shop
  'public.kitchen_mark(jsonb)',
  'public.kitchen_state()',
  'public.my_invites()', // [] for any tablet login
  'public.bo_move_claim(uuid,uuid)', // refuses any tablet login
  'public.latest_app_release()', // the app's own update check; no shop data
  'app.active_shop_id()', // null
  'app.admin_shop_ids()', // empty
  'app.current_shop_ids()', // empty
];

// supabaseDefaults mimics a real Supabase project, which grants EXECUTE on every new function to anon and authenticated.
const server = sharedServer({ supabaseDefaults: true });

describe('function grant audit', () => {
  it('lets anon and authenticated run exactly the allowlisted signatures', async () => {
    // Empty search_path makes regprocedure print schema-qualified names, so an overload is a different entry.
    await server().exec(`set search_path = ''`);
    const r = await server()
      .query<{ sig: string; anon: boolean; authed: boolean }>(
        `select p.oid::regprocedure::text as sig,
                has_function_privilege('anon', p.oid, 'execute') as anon,
                has_function_privilege('authenticated', p.oid, 'execute') as authed
           from pg_proc p join pg_namespace n on n.oid = p.pronamespace
          where n.nspname in ('public', 'app') and p.prokind in ('f', 'p')
            and not exists (select 1 from pg_depend d where d.objid = p.oid and d.deptype = 'e')
          order by 1`,
      )
      .finally(() => server().exec(`reset search_path`));
    expect(r.rows.length).toBeGreaterThan(80);
    expect(r.rows.filter((x) => x.anon).map((x) => x.sig).sort()).toEqual(PUBLIC_ALLOWED);
    expect(r.rows.filter((x) => x.authed).map((x) => x.sig).sort()).toEqual(ALLOWED);
  });

  it('keeps service-only functions away from authenticated but open to service_role', async () => {
    const r = await server().query<{ name: string; authed: boolean; svc: boolean }>(
      `select p.proname as name, has_function_privilege('authenticated', p.oid, 'execute') as authed,
              has_function_privilege('service_role', p.oid, 'execute') as svc
         from pg_proc p where p.pronamespace = 'public'::regnamespace
          and (p.proname like 'billing\\_%' or p.proname in ('report_claim', 'report_finish', 'report_snapshot', 'list_active_shops', 'schedule_daily_report'))`,
    );
    expect(r.rows.length).toBeGreaterThanOrEqual(13);
    for (const f of r.rows) expect({ n: f.name, authed: f.authed, svc: f.svc }).toEqual({ n: f.name, authed: false, svc: true });
  });
});

describe('a kitchen display login', () => {
  /** A value of each argument type, shaped like a real call where a shape matters. */
  const value = (type: string): unknown => {
    if (type === 'uuid') return randomUUID();
    if (type === 'date') return '2026-11-21';
    if (type === 'boolean') return false;
    if (type === 'integer' || type === 'bigint') return 1;
    if (type === 'timestamp with time zone') return '2026-11-21T00:00:00Z';
    if (type === 'jsonb') return JSON.stringify({ action_id: randomUUID(), pending: 0, problems: 0, done: true });
    return 'x';
  };

  it('can use only its own allowed calls, and reads or writes no table', async () => {
    const db = server();
    const { owner } = await seedPushServer(db);
    const k = await addAuthUser(db, 'kitchen@test.local');
    await markPaired(db, k);
    await as(db, owner, (tx) => tx.query(`select bo_provision_kitchen('kitchen@test.local', 'K1')`));
    const tables = (
      await db.query<{ t: string }>(`select format('%I.%I', schemaname, tablename) as t from pg_tables where schemaname in ('public', 'auth', 'app')`)
    ).rows.map((r) => r.t);
    const snapshot = async () => {
      const out: string[] = [];
      for (const t of tables) {
        const r = await db.query<{ h: string }>(`select count(*) || ':' || coalesce(md5(string_agg(x::text, ',' order by x::text)), '') as h from ${t} x`);
        out.push(`${t} ${r.rows[0]!.h}`);
      }
      return out;
    };
    const before = await snapshot();

    const fns = (
      await db.query<{ name: string; args: string[]; sig: string }>(
        `select n.nspname || '.' || p.proname as name, array(select format_type(a, null) from unnest(p.proargtypes) a) as args,
                n.nspname || '.' || p.proname || '(' || array_to_string(array(select format_type(a, null) from unnest(p.proargtypes) a), ',') || ')' as sig
           from pg_proc p join pg_namespace n on n.oid = p.pronamespace
          where n.nspname in ('public', 'app') and has_function_privilege('authenticated', p.oid, 'execute')
            and not exists (select 1 from pg_depend d where d.objid = p.oid and d.deptype = 'e')`,
      )
    ).rows;
    expect(fns.length).toBe(ALLOWED.length);
    const refusal = /rejected: (not a device|not a kitchen|not owner|no permission \(settings\)|not a member of that shop|no shop|a tablet login cannot create a shop|not signed in)/;
    const answered: string[] = [];
    for (const f of fns) {
      // The public QR calls are open to anyone at all, a kitchen login included.
      if (KITCHEN_ALLOWED.includes(f.sig) || PUBLIC_ALLOWED.includes(f.sig)) continue;
      const call = `select ${f.name}(${f.args.map((t, i) => `$${i + 1}::${t}`).join(', ')}) as r`;
      let outcome: string;
      try {
        const r = await as(db, k, async (tx) => (await tx.query<{ r: unknown }>(call, f.args.map(value))).rows[0]!.r);
        outcome = `returned ${JSON.stringify(r)}`;
      } catch (e) {
        outcome = e instanceof Error ? e.message : String(e);
      }
      // A yes/no question answered "no" gives nothing away.
      if (!refusal.test(outcome) && outcome !== "returned false") answered.push(`${f.sig}: ${outcome}`);
    }
    expect(answered).toEqual([]);

    // The allowed ones carry no shop data beyond the kitchen's own.
    const call = (sql: string) => as(db, k, async (tx) => (await tx.query<{ r: unknown }>(`select ${sql} as r`)).rows[0]!.r);
    expect(await call('accept_invites()')).toEqual([]);
    expect(await call('bo_whoami()')).toMatchObject({ role: 'device', shopId: null, shopName: null, shops: [] });
    expect(await call('latest_app_release()')).toBeNull();
    expect(await call('app.active_shop_id()')).toBeNull();
    expect(await call('app.admin_shop_ids()::text')).toBe('{}');
    expect(await call('app.current_shop_ids()::text')).toBe('{}');
    expect(Object.keys((await call('kitchen_state()')) as object).sort()).toEqual(['now', 'open', 'outletName', 'recall', 'stations']);

    for (const t of tables.filter((x) => x.startsWith('public.'))) {
      const tries = [
        `select count(*)::int as n from ${t}`,
        `with d as (delete from ${t} returning 1) select count(*)::int as n from d`,
        `insert into ${t} default values returning 1 as n`,
      ];
      for (const sql of tries) {
        let n: unknown;
        try {
          n = await as(db, k, async (tx) => (await tx.query<{ n: number }>(sql)).rows[0]?.n ?? 0);
        } catch {
          n = 'refused';
        }
        // app_releases is the public list of app builds: every signed-in user may read it.
        if (t === 'public.app_releases' && sql.startsWith('select')) continue;
        expect({ sql, leaked: n !== 'refused' && n !== 0 }).toEqual({ sql, leaked: false });
      }
    }
    expect(await snapshot()).toEqual(before);
  });
});
