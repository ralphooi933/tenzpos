// Unanswered help questions: hosted shops only, nothing about who asked, bounded, and no API role can read them.
import { randomUUID } from 'node:crypto';
import { beforeEach, describe, expect, it } from 'vitest';
import type { PGlite } from '@electric-sql/pglite';
import { addUser, as, sharedServer } from './harness';

const server = sharedServer({ supabaseDefaults: true });
let db: PGlite;
beforeEach(async () => {
  db = server();
  await db.exec(`delete from app.help_questions; delete from app.rate_counters; update app.deployment_config set billing_mode = 'hosted'`);
});

const ask = (user: string | null, question: unknown) =>
  as(db, user, async (tx) => (await tx.query<{ r: boolean }>('select public.help_question($1::jsonb) as r', [JSON.stringify({ question })])).rows[0]!.r);
const kept = async () => (await db.query<{ question: string; asked: number }>('select question, asked from app.help_questions order by question')).rows;

describe('help questions', () => {
  it('keeps the words and a count, without numbers, emails or links', async () => {
    const owner = await addUser(db, 'owner');
    expect(await ask(owner, 'Scale broken 0123456789 me@shop.test http://x.test/a')).toBe(true);
    expect(await ask(owner, 'scale   broken 99 other@shop.test www.y.test')).toBe(true);
    expect(await kept()).toEqual([{ question: 'scale broken _', asked: 2 }]);
    expect(await ask(owner, '123 456')).toBe(false);
  });

  it('cannot be read or written directly by any shop, and is not open to a stranger', async () => {
    const owner = await addUser(db, 'owner');
    for (const sql of ['select * from app.help_questions', `insert into app.help_questions (question) values ('x')`, 'delete from app.help_questions']) {
      await expect(as(db, owner, (tx) => tx.query(sql))).rejects.toThrow(/permission denied/);
    }
    await expect(ask(null, 'scale broken')).rejects.toThrow(/permission denied/);
    const nobody = randomUUID();
    await db.query('insert into auth.users (id, email) values ($1, $2)', [nobody, `${nobody}@test.local`]);
    expect(await ask(nobody, 'scale broken')).toBe(false);
  });

  it('is bounded per shop and in length', async () => {
    const owner = await addUser(db, 'owner');
    const results: boolean[] = [];
    for (let i = 0; i < 12; i++) results.push(await ask(owner, `question ${'abcdefghijkl'[i]} ${'long '.repeat(100)}`));
    expect(results.filter(Boolean)).toHaveLength(10);
    expect((await kept()).every((r) => r.question.length <= 160)).toBe(true);
  });

  it('takes nothing on a self-hosted server', async () => {
    const owner = await addUser(db, 'owner');
    await db.query(`update app.deployment_config set billing_mode = 'selfhost'`);
    expect(await ask(owner, 'scale broken')).toBe(false);
    expect(await kept()).toEqual([]);
  });
});
