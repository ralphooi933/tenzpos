// DEMO ONLY: the real migrations (and the auth shim PGlite needs), shared with Solo mode (src/solo/migrations.ts).
import { allMigrations } from '../../solo/migrations';

export function migrationSql(): string[] {
  return allMigrations().map((m) => m.sql);
}

/** The newest migration's file name: the saved demo database is rebuilt whenever it changes. */
export function migrationVersion(): string {
  return allMigrations().at(-1)!.name;
}
