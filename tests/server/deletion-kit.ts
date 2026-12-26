import type { PGlite } from '@electric-sql/pglite';

/** A member with every personal field filled, put straight in the table. */
export async function addMember(db: PGlite, shop: string, id: string, phone: string): Promise<void> {
  await db.query(
    `insert into members (id, shop_id, phone, name, email, birthday, notes, marketing_consent)
     values ($1, $2, $3, 'Siti', 'birthday@example.test', '1990-01-02', 'likes rye', true)`,
    [id, shop, phone],
  );
}
