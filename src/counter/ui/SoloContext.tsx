// What Solo mode adds to the counter's menu. Null on a counter connected to a server.
import { createContext, useContext, type ReactNode } from 'react';
import { Button } from '../../ui';

export interface SoloMenu {
  openGuide(): void;
  /** Asks for an owner's or manager's PIN first. */
  openBackOffice(): void;
  /** Told who is signed in at the counter, and null when it locks. */
  signedIn?(staffId: string | null): void;
  /** Asks for the owner's PIN first, then opens "Move this shop to a server". */
  openMove?(): void;
  /** The backup line or banner for the counter's screens. */
  status?: ReactNode;
  /** The setup's test sale: what to tap, while that step is open. */
  testSale?: ReactNode;
  /** Shown above every counter screen (the computer version's data warning). */
  banner?: ReactNode;
}

const Ctx = createContext<SoloMenu | null>(null);
export const SoloMenuProvider = Ctx.Provider;
export const useSoloMenu = (): SoloMenu | null => useContext(Ctx);

/** The same two entries for the screen without a side menu that a signed-in person sees (Open shift). Never the PIN screen. */
export function SoloLinks({ className = '' }: { className?: string }) {
  const solo = useSoloMenu();
  if (!solo) return null;
  return (
    <div className={`flex flex-wrap justify-center gap-3 ${className}`}>
      {solo.testSale && <div className="w-full">{solo.testSale}</div>}
      {solo.status && <div className="w-full text-center [&_p]:justify-center">{solo.status}</div>}
      <Button onClick={solo.openGuide} className="min-h-12 text-lg font-semibold">
        Setup guide
      </Button>
      <Button onClick={solo.openBackOffice} className="min-h-12 text-lg font-semibold">
        Back office
      </Button>
    </div>
  );
}
