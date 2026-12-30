// Everything the counter keeps on the tablet (outbox, sales, settings, printer setup...), as data that can go in a backup.
import Dexie from 'dexie';
import { PosDb, type PosDbOptions } from '../../counter/db/schema';

export interface TableDump {
  /** Dexie's schema string, so an older backup can be rebuilt at its own version and upgraded. */
  schema: string;
  rows: unknown[];
}

export interface CounterDump {
  dbVersion: number;
  tables: Record<string, TableDump>;
}

/** The newest counter database version this app knows. */
export const counterVersion = (db: PosDb): number => db.verno;

/** Never in a backup: the backup's own state (set up again at restore), a PIN lock-out, and which tablet this one is. */
const LEFT_OUT = new Set(['soloBackup', 'soloMove', 'soloMoved', 'soloTablet', 'pinFails', 'pinApprovalFails', 'pinWrongHour', 'pinLockUntil', 'pinLockLeft']);

export async function dumpCounter(db: PosDb): Promise<CounterDump> {
  await db.open();
  return db.transaction('r', db.tables, async () => {
    const tables: Record<string, TableDump> = {};
    for (const t of db.tables) {
      let rows: unknown[] = await t.toArray();
      if (t.name === 'meta') rows = rows.filter((r) => !LEFT_OUT.has((r as { key: string }).key));
      tables[t.name] = { schema: [t.schema.primKey.src, ...t.schema.indexes.map((i) => i.src)].join(', '), rows };
    }
    return { dbVersion: db.verno, tables };
  });
}

/** Replaces everything in the counter's database, all or nothing. */
export async function replaceCounter(db: PosDb, dump: CounterDump): Promise<void> {
  await db.open();
  await db.transaction('rw', db.tables, async () => {
    for (const t of db.tables) {
      await t.clear();
      const rows = dump.tables[t.name]?.rows;
      if (rows?.length) await t.bulkPut(rows as never[]);
    }
  });
}

/**
 * A dump from an older app, brought to today's shape by the counter's own database upgrades: it is written into a scratch
 * database at its old version, which is then opened as today's.
 */
export async function upgradeCounter(dump: CounterDump, current: number, opts?: PosDbOptions): Promise<CounterDump> {
  if (dump.dbVersion === current) return dump;
  const name = `tenzpos-restore-${crypto.randomUUID()}`;
  const old = new Dexie(name, opts);
  old.version(dump.dbVersion).stores(Object.fromEntries(Object.entries(dump.tables).map(([n, t]) => [n, t.schema])));
  try {
    await old.open();
    for (const [n, t] of Object.entries(dump.tables)) if (t.rows.length) await old.table(n).bulkPut(t.rows);
    old.close();
    const now = new PosDb(name, opts);
    try {
      return await dumpCounter(now);
    } finally {
      now.close();
    }
  } finally {
    old.close();
    await Dexie.delete(name);
  }
}

// JSON cannot carry dates or bytes by itself.
export function encodeCounter(dump: CounterDump): string {
  return JSON.stringify(dump, function (this: Record<string, unknown>, key, value: unknown) {
    const raw = this[key];
    if (raw instanceof Date) return { $date: raw.toISOString() };
    if (raw instanceof Uint8Array) return { $bytes: Array.from(raw) };
    return value;
  });
}

export function decodeCounter(json: string): CounterDump {
  return JSON.parse(json, (_k, v: unknown) => {
    const o = v as { $date?: string; $bytes?: number[] } | null;
    if (o && typeof o === 'object') {
      if (typeof o.$date === 'string' && Object.keys(o).length === 1) return new Date(o.$date);
      if (Array.isArray(o.$bytes) && Object.keys(o).length === 1) return new Uint8Array(o.$bytes);
    }
    return v;
  }) as CounterDump;
}
