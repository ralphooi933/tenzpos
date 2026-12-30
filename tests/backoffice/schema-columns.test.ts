// Every table and column the back office names in a query exists, and every kind of audit line can be filtered for.
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { AUDIT_ACTION_GROUPS } from '../../src/backoffice/services/audit';
import { world } from '../server/attack/s6-kit';

const w = world();
const files = (dir: string): string[] =>
  readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? files(join(dir, e.name)) : /\.tsx?$/.test(e.name) ? [join(dir, e.name)] : []));

/** The text of the call that starts at `from`, up to its closing bracket. */
function call(src: string, from: number): string {
  let depth = 0;
  for (let i = src.indexOf('(', from); i < src.length; i++) {
    if (src[i] === '(') depth++;
    else if (src[i] === ')' && --depth === 0) return src.slice(from, i);
  }
  return src.slice(from);
}

it('names only tables and columns that exist', async () => {
  const have = new Map<string, Set<string>>();
  const cols = await w.db.query<{ t: string; c: string }>(`select table_name t, column_name c from information_schema.columns where table_schema = 'public'`);
  for (const { t, c } of cols.rows) have.set(t, (have.get(t) ?? new Set()).add(c));
  const bad: string[] = [];
  let seen = 0;
  for (const f of files('src/backoffice').filter((x) => !x.includes('demo'))) {
    const src = readFileSync(f, 'utf8');
    for (const m of src.matchAll(/(?:selectAll\(\s*(?:deps\.)?gw,|gw\.(?:select|update|remove)\()\s*'([a-z_0-9]+)'/g)) {
      seen++;
      const table = m[1]!;
      if (!have.has(table)) bad.push(`${f}: no table ${table}`);
      else for (const c of call(src, m.index!).matchAll(/col: '([a-z_0-9]+)'/g)) if (!have.get(table)!.has(c[1]!)) bad.push(`${f}: ${table}.${c[1]}`);
    }
  }
  expect(seen).toBeGreaterThan(30);
  expect(bad).toEqual([]);
});

it('offers a filter for every kind of audit line the server writes', async () => {
  const fns = await w.db.query<{ s: string }>(`select p.prosrc s from pg_proc p join pg_namespace n on n.oid = p.pronamespace where n.nspname in ('public', 'app')`);
  const kinds = new Set<string>();
  for (const { s } of fns.rows) for (const m of s.matchAll(/audit_write\([^,;]+,\s*(?:case when [^;]*? then )?'([a-z_]+)\./g)) kinds.add(m[1]!);
  // The row triggers name their kind as an argument.
  const triggers = await w.db.query<{ d: string }>(`select pg_get_triggerdef(t.oid) d from pg_trigger t join pg_proc p on p.oid = t.tgfoid where p.proname = 'audit_generic'`);
  for (const { d } of triggers.rows) kinds.add(/audit_generic\('[a-z_]+', '([a-z_]+)'/.exec(d)![1]!);
  expect(kinds.size).toBeGreaterThan(25);
  expect([...kinds].filter((k) => !AUDIT_ACTION_GROUPS.some((g) => g.value === k))).toEqual([]);
});
