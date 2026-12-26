// What an owner does on a money form, using the form's own rule (drawerChoice) on the real server's lists.
import { drawerChoice } from '../../src/backoffice/ui/books/drawerChoice';
import { dayOf, type setup } from './books-drawer-kit';

type Kit = ReturnType<typeof setup>;
export async function formSees(k: Kit, dir: 'out' | 'in', sen: number, date: string) {
  const drawer = await k.look({ op: 'drawer' });
  const list = await k.look({ op: 'shifts' });
  const { found, ask } = drawerChoice(drawer.items, list.rows, dir, sen, date);
  return { found, ask };
}

/**
 * Accepts what is chosen already. Asked "before those counts, or after one of them?", answers truthfully; the optional list is
 * never touched. `after` says whether the money left (or entered) that closing's drawer after its count; it is only called for
 * closings on screen.
 */
export async function ownerSays(k: Kit, dir: 'out' | 'in', sen: number, date: string, after: (shiftId: string) => boolean): Promise<Record<string, unknown>> {
  const { found, ask } = await formSees(k, dir, sen, date);
  if (found) return { link: { kind: found.kind, id: found.id } };
  const said = ask.find((s) => after(s.id) && (dir === 'in' || s.leftSen >= sen));
  return said ? { after_shift_id: said.id } : {};
}

export async function cost(k: Kit, sen: number, day: number, after = false) {
  const d = await ownerSays(k, 'out', sen, dayOf(day), () => after);
  await k.expense({ amount_sen: sen, date: dayOf(day), ...d });
  return d;
}
