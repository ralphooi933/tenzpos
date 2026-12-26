// The public help page (help.html). Nobody is signed in, so the reader says which TenzPOS they use; nothing is recorded.
import { StrictMode, useState } from 'react';
import { createRoot } from 'react-dom/client';
import '../index.css';
import { BrandLogo, inputClass } from '../ui';
import type { HelpEdition, HelpRun } from './content';
import { HelpBody } from './HelpBody';

export function HelpPage() {
  const [run, setRun] = useState<HelpRun>('hosted');
  const [edition, setEdition] = useState<HelpEdition>('full');
  const select = `${inputClass} mt-1 w-full text-base`;
  return (
    <main className="mx-auto max-w-2xl p-4">
      <a href="/site/index.html" aria-label="TenzPOS home">
        <BrandLogo />
      </a>
      <h1 className="mt-4 text-3xl font-bold tracking-tight text-ink">Help centre</h1>
      <div className="my-4 grid gap-3 sm:grid-cols-2">
        <label className="text-sm font-semibold text-ink-2">
          Which TenzPOS do you use?
          <select className={select} value={run} onChange={(e) => setRun(e.target.value as HelpRun)}>
            <option value="hosted">Online (our server)</option>
            <option value="solo">One device, free (Solo)</option>
            <option value="selfhost">My own server</option>
          </select>
        </label>
        <label className="text-sm font-semibold text-ink-2">
          For
          <select className={select} value={edition} onChange={(e) => setEdition(e.target.value as HelpEdition)}>
            <option value="full">A shop or restaurant</option>
            <option value="event">An event or market stall</option>
          </select>
        </label>
      </div>
      <HelpBody key={`${run}-${edition}`} reader={{ run, edition, role: 'owner' }} />
    </main>
  );
}

const root = document.getElementById('root');
if (root) {
  createRoot(root).render(
    <StrictMode>
      <HelpPage />
    </StrictMode>,
  );
}
