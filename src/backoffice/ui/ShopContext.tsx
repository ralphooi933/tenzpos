import { createContext, useContext, type ReactNode } from 'react';
import type { Whoami } from '../services/auth';

export interface ShopValue {
  shopId: string | null;
  /** The shop's name, or null before it is known. Screens fall back to "TenzPOS". */
  shopName: string | null;
  whoami: Whoami | null;
  /** Billing screens and banners are on (hosted); off for self-host. */
  billingOn: boolean;
  /** The shop lapsed past grace: save actions are disabled everywhere except Billing. */
  readOnly: boolean;
  /** Reloads whoami (after a plan change or a new shop). */
  refresh(): Promise<void>;
  /** The caller's role in the active shop (owner and manager use the back office). */
  role?: 'owner' | 'manager' | null;
  /** Switches the active shop and reloads every screen. Never rejects: a failure shows in switchError. */
  switchShop(shopId: string): Promise<void>;
  /** Set when the user only works in shops others made: make one of their own. */
  newShop?: () => void;
  /** A switch is in progress: the switcher is disabled and the old shop stays on screen. */
  switching?: boolean;
  switchError?: string | null;
}

const NONE: ShopValue = {
  shopId: null,
  shopName: null,
  whoami: null,
  billingOn: false,
  readOnly: false,
  refresh: async () => undefined,
  role: null,
  switchShop: async () => undefined,
  switching: false,
  switchError: null,
};

const Ctx = createContext<ShopValue>(NONE);

/** Outside a provider (a screen under test) there is no shop info and nothing is read-only. */
export function ShopProvider({ value, children }: { value: ShopValue; children: ReactNode }) {
  return <Ctx.Provider value={value}>{children}</Ctx.Provider>;
}

export function useShop(): ShopValue {
  return useContext(Ctx);
}
