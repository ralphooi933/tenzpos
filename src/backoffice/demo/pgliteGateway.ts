// DEMO ONLY. The on-device gateway (src/solo/gateway.ts) plus a stand-in sign-in; never loaded in production.
import type { PGlite } from '@electric-sql/pglite';
import { localGateway } from '../../solo/gateway';
import { GatewayError, type Gateway } from '../data/gateway';

/** Sign-in accepts any user in auth.users whose password is 'pw'. */
export function pgliteGateway(db: PGlite, session: { userId: string | null }, invoke?: Gateway['invoke']): Gateway {
  const gw = localGateway(db, session, invoke);
  return {
    ...gw,
    auth: {
      ...gw.auth,
      async signIn(email, password) {
        const r = await db.query<{ id: string }>('select id from auth.users where email = $1', [email]);
        const user = r.rows[0];
        if (!user || password !== 'pw') throw new GatewayError('auth', 'Invalid login credentials');
        session.userId = user.id;
      },
    },
  };
}
