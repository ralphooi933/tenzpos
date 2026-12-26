import { randomUUID } from 'node:crypto';
import type { ReactElement } from 'react';
import { render } from '@testing-library/react';
import type { PGlite } from '@electric-sql/pglite';
import { hashPin } from '../../src/shared/pinHash';
import type { BoDeps } from '../../src/backoffice/deps';
import { BoDepsProvider } from '../../src/backoffice/ui/BoDepsContext';
import { addUser, as } from '../server/harness';
import { pgliteGateway } from './pgliteGateway';

export interface Session { userId: string | null }

export const OWNER_PIN = '123456';
export const NOW = new Date('2026-11-25T02:00:00Z');

/** Deps over a PGlite server: a fixed clock, sequential ids and cheap PIN hashing. */
export function testBoDeps(db: PGlite, session: Session): BoDeps {
  let n = 0;
  return {
    gw: pgliteGateway(db, session),
    now: () => new Date(NOW),
    newId: () => `id-${++n}`,
    pinIterations: 1000,
  };
}

/**
 * An auth user with no tablet row (a person who has an email and password but no role yet).
 * By default the user has also made a shop (create_shop), so is its owner with no PIN row yet.
 */
export async function addFreshUser(db: PGlite, invited = true): Promise<{ userId: string; email: string }> {
  const userId = randomUUID();
  const email = `${userId}@test.local`;
  await db.query('insert into auth.users (id, email) values ($1, $2)', [userId, email]);
  if (invited) {
    await as(db, userId, (tx) => tx.query('select create_shop($1)', ['Test shop']));
  }
  return { userId, email };
}

export async function emailOf(db: PGlite, userId: string): Promise<string> {
  return (await db.query<{ email: string }>('select email from auth.users where id = $1', [userId])).rows[0]!.email;
}

/** A signed-in owner with an owner staff row (PIN 123456) and a settings row. */
export async function bootOwner(db: PGlite) {
  const userId = await addUser(db, 'owner');
  const staffId = 'staff-owner';
  const pin = await hashPin(OWNER_PIN, 1000);
  await db.query(`insert into staff (id, name, role, pin, active) values ($1, 'Owner', 'owner', $2::jsonb, true)`, [
    staffId,
    JSON.stringify(pin),
  ]);
  await db.query(`insert into settings (id) values ('settings')`);
  const session: Session = { userId };
  return { userId, staffId, email: await emailOf(db, userId), deps: testBoDeps(db, session), session };
}

export function renderBo(ui: ReactElement, deps: BoDeps) {
  return render(<BoDepsProvider deps={deps}>{ui}</BoDepsProvider>);
}
