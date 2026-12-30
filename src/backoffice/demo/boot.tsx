// DEMO ONLY. Loaded by main.tsx solely in `vite --mode demo`; the production build drops it.
import { StrictMode } from 'react';
import type { Root } from 'react-dom/client';
import { PGlite } from '@electric-sql/pglite';
import { BoDepsProvider } from '../ui/BoDepsContext';
import { App } from '../ui/App';
import { realBoDeps, type BoDeps } from '../deps';
import { GatewayError } from '../data/gateway';
import { pgliteGateway } from './pgliteGateway';
import { DEMO_OWNER_ID, DEMO_SEED_VERSION, seedDemo } from './seed';
import { migrationSql, migrationVersion } from './migrations';
import { blobToDataUrl } from '../ui/components/imageResize';

// The name carries the seed version and the newest migration, so a database saved before a schema change is not reused.
const DB_NAME = `tenzpos-bo-demo-${DEMO_SEED_VERSION}-${migrationVersion()}`;

/** A server in this browser: the real migrations plus sample data, kept in IndexedDB. */
export async function openDemoServer(dataDir: string | null = `idb://${DB_NAME}`): Promise<PGlite> {
  if (dataDir === null) {
    const db = new PGlite();
    await db.waitReady;
    for (const sql of migrationSql()) await db.exec(sql);
    await seedDemo(db);
    return db;
  }
  // Seeding straight into IndexedDB flushes on every commit and is very slow: build the server in
  // memory once, then load that snapshot into the persistent database.
  const existing = (await indexedDB.databases?.())?.some((d) => d.name === `/pglite/${DB_NAME}`) ?? false;
  if (existing) {
    const db = new PGlite(dataDir);
    await db.waitReady;
    return db;
  }
  const mem = await openDemoServer(null);
  const dump = await mem.dumpDataDir('none');
  await mem.close();
  const db = new PGlite(dataDir, { loadDataDir: dump });
  await db.waitReady;
  return db;
}

/** Gateway with the owner already signed in; sign-in after a sign-out accepts anything. */
export function demoGateway(db: PGlite) {
  const session: { userId: string | null } = { userId: DEMO_OWNER_ID };
  const gw = pgliteGateway(db, session);
  const real = gw.auth;
  gw.auth = {
    ...real,
    async signIn() {
      session.userId = DEMO_OWNER_ID;
    },
  };
  gw.invoke = async () => {
    throw new GatewayError('other', 'Not available in the demo');
  };
  return gw;
}

async function resetDemo(db: PGlite): Promise<void> {
  await db.close();
  await Promise.all(
    [`/pglite/${DB_NAME}`, DB_NAME].map(
      (n) =>
        new Promise<void>((resolve) => {
          const r = indexedDB.deleteDatabase(n);
          r.onsuccess = r.onerror = r.onblocked = () => resolve();
        }),
    ),
  );
  window.location.reload();
}

function Banner({ db }: { db: PGlite }) {
  return (
    <div
      role="status"
      className="fixed bottom-3 right-3 z-50 flex items-center gap-3 rounded-full border border-line bg-raised py-1.5 pl-4 pr-1.5 text-sm font-bold text-warn"
    >
      <span>DEMO — nothing is saved online</span>
      <button
        type="button"
        onClick={() => void resetDemo(db)}
        className="rounded-full border border-line bg-surface px-3 py-1 font-medium text-ink hover:bg-canvas active:translate-y-px"
      >
        Reset demo data
      </button>
    </div>
  );
}

/** The demo's stand-in for the logo's storage: the PNG is kept as a data: URL under the object path the server expects. */
function demoLogoStore(): Pick<BoDeps, 'uploadLogo' | 'logoPublicUrl'> {
  const urls = new Map<string, string>();
  return {
    async uploadLogo(png, shopId) {
      const path = `${shopId}/logo-${crypto.randomUUID()}.png`;
      urls.set(path, await blobToDataUrl(png));
      return path;
    },
    logoPublicUrl: (path) => urls.get(path) ?? null,
  };
}

export async function mountDemo(root: Root): Promise<void> {
  root.render(<p className="p-6 text-ink-2">Starting demo...</p>);
  try {
    const db = await openDemoServer();
    root.render(
      <StrictMode>
        <BoDepsProvider deps={{ ...realBoDeps(demoGateway(db)), pinIterations: 1000, uploadPhoto: blobToDataUrl, ...demoLogoStore(), billingMode: 'selfhost' }}>
          <App />
          <Banner db={db} />
          <div className="h-10" />
        </BoDepsProvider>
      </StrictMode>,
    );
  } catch (e) {
    root.render(
      <p role="alert" className="p-6 text-danger">
        Demo failed to start: {String(e)}. Try clearing site data for this page.
      </p>,
    );
  }
}
