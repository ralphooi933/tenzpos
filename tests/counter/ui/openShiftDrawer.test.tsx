import { afterEach, describe, expect, it } from 'vitest';
import { cleanup, render, screen } from '@testing-library/react';
import { seedDemo } from '../../../src/counter/db/seed';
import { DepsProvider } from '../../../src/counter/ui/DepsContext';
import { OpenShift } from '../../../src/counter/ui/screens/OpenShift';
import { testDeps } from '../helpers';

afterEach(cleanup);

/** The Open shift screen of a tablet whose last sync said this about its cash drawer. */
async function show(drawer: { drawerSharedWith?: string[]; drawerOpenOn?: string }) {
  const deps = testDeps();
  await seedDemo(deps);
  const s = (await deps.db.settings.get('settings'))!;
  await deps.db.settings.put({ ...s, outlet: { id: 'o1', code: 'MAIN', name: 'Main', address: '', phone: '', assignmentId: 'a1', ...drawer } });
  const staff = (await deps.db.staff.toArray())[0]!;
  render(
    <DepsProvider deps={deps}>
      <OpenShift staff={staff} onLock={() => {}} beforeOpen={async () => {}} />
    </DepsProvider>,
  );
}

describe('Open shift with a shared cash drawer', () => {
  it('warns that the other tablet has the drawer open, and how to carry on', async () => {
    await show({ drawerSharedWith: ['T2'], drawerOpenOn: 'T2' });
    expect(await screen.findByRole('status')).toHaveTextContent(
      'This tablet shares its cash drawer with T2, whose shift is open. Close the shift on T2 first, or give this tablet its own drawer in the back office under Devices.',
    );
    // What the tablet knows can be out of date: the server decides.
    expect(screen.getByRole('button', { name: 'Open shift' })).toBeEnabled();
  });

  it('says nothing while the other tablet has no shift open', async () => {
    await show({ drawerSharedWith: ['T2'] });
    await screen.findByRole('button', { name: 'Open shift' });
    expect(screen.queryByRole('status')).not.toBeInTheDocument();
  });
});
