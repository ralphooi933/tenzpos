/*
 * Writes a sorted text dump of the schema that all migrations leave behind, for comparing two states of
 * supabase/migrations. Not a test: run it by hand.
 *
 *   node tests/tools/schema-dump/dump.mjs <out.txt> [--strip] [--defaults] [--repo <dir>]
 *
 *   --strip     drop comments and blank space from function bodies, so a comment-only edit compares equal
 *   --defaults  first apply Supabase-like default grants, as tests/server/harness does with supabaseDefaults
 *   --repo      read supabase/ from another checkout
 */
import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { PGlite } from '@electric-sql/pglite';

const args = process.argv.slice(2);
const flag = (name) => args.includes(name);
const out = args.find((a, i) => !a.startsWith('--') && args[i - 1] !== '--repo');
if (!out) throw new Error('usage: dump.mjs <out.txt> [--strip] [--defaults] [--repo <dir>]');
const repoAt = args.indexOf('--repo');
const repo = repoAt >= 0 ? resolve(args[repoAt + 1]) : resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const supabase = join(repo, 'supabase');

/* Just enough of Supabase's storage and pg_cron for the guarded parts of the migrations to run and be dumped. */
const STUBS = `
  create schema storage;
  create table storage.buckets (id text primary key, name text, public boolean, file_size_limit bigint, allowed_mime_types text[]);
  create table storage.objects (bucket_id text, name text, owner uuid);
  alter table storage.objects enable row level security;
  create function storage.foldername(name text) returns text[] language sql immutable as $$ select string_to_array(name, '/') $$;
  create schema cron;
  create table cron.job (jobname text primary key, schedule text, command text);
  create function cron.schedule(n text, s text, c text) returns bigint language sql as
    $$ insert into cron.job values (n, s, c) on conflict (jobname) do update set schedule = excluded.schedule, command = excluded.command returning 1::bigint $$;
  create function cron.unschedule(n text) returns boolean language sql as $$ delete from cron.job where jobname = n returning true $$;
`;

const db = new PGlite();
await db.exec(readFileSync(join(supabase, 'tests', 'auth_shim.sql'), 'utf8'));
await db.exec(STUBS);
if (flag('--defaults')) {
  await db.exec(`
    alter default privileges in schema public grant all on tables to anon, authenticated, service_role;
    alter default privileges in schema public grant all on sequences to anon, authenticated, service_role;
    alter default privileges in schema public grant all on functions to anon, authenticated, service_role;`);
}
for (const f of readdirSync(join(supabase, 'migrations')).filter((f) => f.endsWith('.sql')).sort()) {
  try {
    await db.exec(readFileSync(join(supabase, 'migrations', f), 'utf8'));
  } catch (e) {
    throw new Error(`${f}: ${e.message}`);
  }
}

/** Removes SQL and PL/pgSQL comments and all blank space outside string literals. */
function strip(sql) {
  let outText = '';
  let i = 0;
  let pendingSpace = false;
  const emit = (s) => {
    if (pendingSpace && /[\w$]$/.test(outText) && /^[\w$]/.test(s)) outText += ' ';
    pendingSpace = false;
    outText += s;
  };
  while (i < sql.length) {
    const rest = sql.slice(i, i + 80);
    if (rest.startsWith('--')) {
      const end = sql.indexOf('\n', i);
      i = end < 0 ? sql.length : end;
      pendingSpace = true;
      continue;
    }
    if (rest.startsWith('/*')) {
      let depth = 0;
      do {
        if (sql.startsWith('/*', i)) { depth++; i += 2; }
        else if (sql.startsWith('*/', i)) { depth--; i += 2; }
        else i++;
      } while (depth > 0 && i < sql.length);
      pendingSpace = true;
      continue;
    }
    const c = sql[i];
    if (c === "'" || c === '"') {
      const escapes = c === "'" && /(^|[^\w$])[eE]$/.test(sql.slice(Math.max(0, i - 2), i));
      let j = i + 1;
      while (j < sql.length) {
        if (escapes && sql[j] === '\\') { j += 2; continue; }
        if (sql[j] === c) {
          if (sql[j + 1] === c) { j += 2; continue; }
          break;
        }
        j++;
      }
      emit(sql.slice(i, j + 1));
      i = j + 1;
      continue;
    }
    const tag = c === '$' && /^\$([A-Za-z_]\w*)?\$/.exec(rest);
    if (tag) {
      const end = sql.indexOf(tag[0], i + tag[0].length);
      if (end > 0) {
        emit(tag[0] + strip(sql.slice(i + tag[0].length, end)) + tag[0]);
        i = end + tag[0].length;
        continue;
      }
    }
    if (/\s/.test(c)) { pendingSpace = true; i++; continue; }
    emit(c);
    i++;
  }
  return outText;
}

const SCHEMAS = `('public', 'app', 'auth', 'storage', 'cron', 'extensions')`;
const lines = [];
async function section(title, sql, format) {
  const { rows } = await db.query(sql);
  lines.push(`===== ${title} (${rows.length}) =====`);
  lines.push(...rows.map(format ?? ((r) => Object.values(r).map((v) => (v === null ? '-' : typeof v === 'object' ? JSON.stringify(v) : v)).join(' | '))).sort());
}
const acl = (col) => `(select string_agg(a::text, ',' order by a::text) from unnest(${col}) a)`;

await section('schemas', `select nspname, pg_get_userbyid(nspowner) as owner, ${acl('nspacl')} as acl from pg_namespace where nspname !~ '^pg_' and nspname <> 'information_schema'`);
await section('extensions', `select extname, extversion from pg_extension`);
await section('default privileges', `select pg_get_userbyid(defaclrole) as role, coalesce(n.nspname, '') as schema, defaclobjtype, ${acl('defaclacl')} as acl from pg_default_acl d left join pg_namespace n on n.oid = d.defaclnamespace`);
await section('types', `select n.nspname, t.typname, t.typtype,
    (select string_agg(enumlabel, ',' order by enumsortorder) from pg_enum where enumtypid = t.oid) as labels,
    format_type(t.typbasetype, t.typtypmod) as base, t.typnotnull,
    (select string_agg(a.attname || ' ' || format_type(a.atttypid, a.atttypmod), ', ' order by a.attnum) from pg_attribute a where a.attrelid = t.typrelid and a.attnum > 0) as fields,
    ${acl('t.typacl')} as acl
  from pg_type t join pg_namespace n on n.oid = t.typnamespace
  left join pg_class c on c.oid = t.typrelid
  where n.nspname in ${SCHEMAS} and (t.typtype in ('e', 'd', 'r') or (t.typtype = 'c' and c.relkind = 'c'))`);
await section('relations', `select n.nspname || '.' || c.relname as name, c.relkind, c.relpersistence, c.relrowsecurity, c.relforcerowsecurity, c.relreplident,
    pg_get_userbyid(c.relowner) as owner, array_to_string(c.reloptions, ',') as options, ${acl('c.relacl')} as acl
  from pg_class c join pg_namespace n on n.oid = c.relnamespace where n.nspname in ${SCHEMAS} and c.relkind in ('r', 'p', 'v', 'm', 'S', 'f')`);
await section('columns', `select n.nspname || '.' || c.relname as name, row_number() over (partition by c.oid order by a.attnum) as position, a.attname,
    format_type(a.atttypid, a.atttypmod) as type, a.attnotnull, a.attidentity, a.attgenerated, pg_get_expr(d.adbin, d.adrelid) as default,
    ${acl('a.attacl')} as acl
  from pg_attribute a join pg_class c on c.oid = a.attrelid join pg_namespace n on n.oid = c.relnamespace
  left join pg_attrdef d on d.adrelid = a.attrelid and d.adnum = a.attnum
  where n.nspname in ${SCHEMAS} and c.relkind in ('r', 'p', 'v', 'm', 'f') and a.attnum > 0 and not a.attisdropped`);
await section('sequences', `select schemaname, sequencename, data_type::text, start_value, min_value, max_value, increment_by, cycle from pg_sequences where schemaname in ${SCHEMAS}`);
await section('constraints', `select n.nspname || '.' || coalesce(c.relname, t.typname) as on, con.conname, pg_get_constraintdef(con.oid) as def, con.convalidated
  from pg_constraint con join pg_namespace n on n.oid = con.connamespace
  left join pg_class c on c.oid = con.conrelid left join pg_type t on t.oid = con.contypid where n.nspname in ${SCHEMAS}`);
await section('indexes', `select schemaname || '.' || tablename as on, indexname, indexdef from pg_indexes where schemaname in ${SCHEMAS}`);
await section('policies', `select schemaname || '.' || tablename as on, policyname, permissive, roles::text, cmd, qual, with_check from pg_policies`);
await section('triggers', `select n.nspname || '.' || c.relname as on, t.tgname, t.tgenabled, pg_get_triggerdef(t.oid) as def
  from pg_trigger t join pg_class c on c.oid = t.tgrelid join pg_namespace n on n.oid = c.relnamespace where not t.tgisinternal and n.nspname in ${SCHEMAS}`);
await section('views', `select schemaname || '.' || viewname as name, definition from pg_views where schemaname in ${SCHEMAS}`);
await section('object comments', `select d.classoid::regclass::text as catalog, pg_describe_object(d.classoid, d.objoid, d.objsubid) as object, d.description
  from pg_description d where d.objoid >= 16384`);
await section(
  'functions',
  `select p.oid::regprocedure::text as signature, n.nspname, pg_get_function_arguments(p.oid) as args, pg_get_function_result(p.oid) as result,
    l.lanname, p.prosecdef, p.provolatile, p.proisstrict, p.proleakproof, p.proparallel, array_to_string(p.proconfig, ';') as config,
    pg_get_userbyid(p.proowner) as owner, ${acl('p.proacl')} as acl, p.prosrc
  from pg_proc p join pg_namespace n on n.oid = p.pronamespace join pg_language l on l.oid = p.prolang
  where n.nspname in ${SCHEMAS} and not exists (select 1 from pg_depend d where d.objid = p.oid and d.deptype = 'e')`,
  (r) =>
    `\n--- ${r.nspname}: ${r.signature}\nargs: ${r.args}\nreturns: ${r.result}\nlanguage: ${r.lanname} definer: ${r.prosecdef} volatility: ${r.provolatile}` +
    ` strict: ${r.proisstrict} leakproof: ${r.proleakproof} parallel: ${r.proparallel}\nconfig: ${r.config}\nowner: ${r.owner}\nacl: ${r.acl}\nbody:\n` +
    (flag('--strip') ? strip(r.prosrc) : r.prosrc.replace(/\r\n/g, '\n')),
);

/* Rows the migrations themselves insert (lists, settings, cron jobs, buckets). */
const tables = await db.query(`select format('%I.%I', schemaname, tablename) as t from pg_tables where schemaname in ${SCHEMAS} order by 1`);
lines.push('===== rows left by the migrations =====');
for (const { t } of tables.rows) {
  const { rows } = await db.query(`select to_jsonb(x)::text as r from ${t} x order by 1`);
  for (const { r } of rows) lines.push(`${t}: ${flag('--strip') && t === 'cron.job' ? strip(r) : r}`);
}

writeFileSync(out, lines.join('\n') + '\n');
await db.close();
console.log(`${out}: ${lines.length} entries`);
