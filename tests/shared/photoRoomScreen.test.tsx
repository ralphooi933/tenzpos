// @vitest-environment jsdom
// "Make room": removed photos, a database that cannot be made smaller, and a copy with a picture missing (N7).
import { expect, it } from 'vitest';
import '@testing-library/jest-dom/vitest';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { BoDeps } from '../../src/backoffice/deps';
import { BoDepsProvider } from '../../src/backoffice/ui/BoDepsContext';
import { PhotoRoom } from '../../src/backoffice/ui/books/PhotoRoom';

it('does not offer photos that were removed when making the file smaller fails', async () => {
  const user = userEvent.setup();
  let here = [{ id: 'a', date: '2024-01-05', supplier: 'Flour man', number: '1', page: 1, mime: 'image/jpeg', size: 300000 }];
  const deps = {
    solo: { compact: async () => { throw new Error('out of memory'); } },
    gw: { rpc: async (fn: string, { p }: { p: { op: string } }) => {
      if (fn === 'bo_books_export') return { rows: here.map((r) => ({ ...r, data: '/9j/' })) };
      if (p.op === 'list') return { rows: here };
      const removed = here.length;
      here = [];
      return { removed };
    } },
  } as unknown as BoDeps;
  render(<BoDepsProvider deps={deps}><PhotoRoom download={async () => true} /></BoDepsProvider>);
  await user.click(await screen.findByRole('button', { name: /1\. Save a copy/ }));
  await user.click(await screen.findByRole('checkbox'));
  await user.click(screen.getByRole('button', { name: /2\. Remove/ }));
  expect(await screen.findByText(/Removed 1 photos/, undefined, { timeout: 3000 })).toBeInTheDocument();
  expect(screen.queryByRole('button', { name: /1\. Save a copy/ })).toBeNull();
});

it('makes no copy, and offers no removal, when a picture cannot be read', async () => {
  const user = userEvent.setup();
  const here = [{ id: 'a', date: '2024-01-05', supplier: 'Flour man', number: '1', page: 1, mime: 'image/jpeg', size: 300000 }];
  const downloaded: string[] = [];
  const deps = {
    solo: {},
    gw: { rpc: async (fn: string) => (fn === 'bo_books_export' ? { rows: [] } : { rows: here }) },
  } as unknown as BoDeps;
  render(<BoDepsProvider deps={deps}><PhotoRoom download={async (name) => downloaded.push(name)} /></BoDepsProvider>);
  await user.click(await screen.findByRole('button', { name: /1\. Save a copy/ }));
  expect(await screen.findByRole('alert')).toHaveTextContent(/no copy was made/);
  expect(downloaded).toEqual([]);
  expect(screen.queryByRole('button', { name: /2\. Remove/ })).toBeNull();
});
