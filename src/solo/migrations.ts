// The real migrations, bundled as text in file order, preceded by the small stand-in for what Supabase provides
// (the API roles and auth.uid()). Solo mode runs exactly the SQL a server runs. No sample data is in here.
import authShim from '../../supabase/tests/auth_shim.sql?raw';

const files = import.meta.glob('../../supabase/migrations/*.sql', { query: '?raw', import: 'default', eager: true }) as Record<string, string>;

export interface Migration {
  name: string;
  sql: string;
}

/** Sorts before every migration file. */
const SHIM = '00000000000000_auth_shim';

export function allMigrations(): Migration[] {
  return [
    { name: SHIM, sql: authShim },
    ...Object.keys(files)
      .sort()
      .map((k) => ({ name: k.slice(k.lastIndexOf('/') + 1).replace(/\.sql$/, ''), sql: files[k]! })),
  ];
}
