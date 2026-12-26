import { createClient } from '@supabase/supabase-js';
import './motion';
import './demo';
import './helper';
import { submitSignup, type SignupClient, type SignupErrors } from './signup';

// Sign-up. Same env vars as the back office; a missing env shows a message instead of crashing.
const url = (import.meta.env.VITE_SUPABASE_URL as string | undefined) ?? '';
const anonKey = (import.meta.env.VITE_SUPABASE_ANON_KEY as string | undefined) ?? '';
// The storage key is shared with the back office, so the session made here carries over to it. The back office must
// create its Supabase client with this same storageKey ('tenzpos-auth'), or it will not see the signed-in owner.
const client = url && anonKey
  ? createClient(url, anonKey, { auth: { persistSession: true, storageKey: 'tenzpos-auth', autoRefreshToken: true } })
  : null;

const form = document.getElementById('signup-form') as HTMLFormElement;
const button = document.getElementById('signup-btn') as HTMLButtonElement;
const buttonLabel = button.innerHTML;
const msg = document.getElementById('form-msg')!;
// The build removes the box for a self-hosted copy (site/legalBuild.ts).
const requireTerms = import.meta.env.VITE_BILLING_MODE !== 'selfhost';
const FIELD_IDS = { shopName: 'shop', email: 'email', password: 'password', acceptedTerms: 'terms' } as const;

const setErrors = (e: SignupErrors) => {
  let first: HTMLElement | null = null;
  (Object.keys(FIELD_IDS) as (keyof typeof FIELD_IDS)[]).forEach((k) => {
    const input = document.getElementById(FIELD_IDS[k]);
    const err = document.getElementById(`${FIELD_IDS[k]}-err`);
    if (!input || !err) return;
    err.textContent = e[k] ?? '';
    err.hidden = !e[k];
    input.setAttribute('aria-invalid', String(Boolean(e[k])));
    if (e[k] && !first) first = input;
  });
  (first as HTMLElement | null)?.focus();
};
// Confirmations are polite; a blocking error is assertive and takes focus so a screen reader lands on it.
const say = (text: string, error = false, link?: { href: string; label: string }) => {
  msg.textContent = text;
  if (link) {
    msg.append(' ');
    const a = document.createElement('a');
    a.href = link.href;
    a.textContent = link.label;
    msg.append(a);
  }
  msg.classList.toggle('is-error', error);
  msg.setAttribute('role', error ? 'alert' : 'status');
  msg.setAttribute('aria-live', error ? 'assertive' : 'polite');
};
let inFlight = false;

form.addEventListener('submit', async (ev) => {
  ev.preventDefault();
  if (inFlight) return;
  setErrors({});
  say('');
  if (!client) {
    say('Sign-up is not configured on this site yet. Please check back soon.', true);
    msg.focus();
    return;
  }
  inFlight = true;
  let leaving = false;
  button.disabled = true;
  button.textContent = 'Creating your shop...';
  try {
    const r = await submitSignup(client as unknown as SignupClient, {
      shopName: (form.elements.namedItem('shop') as HTMLInputElement).value,
      email: (form.elements.namedItem('email') as HTMLInputElement).value,
      password: (form.elements.namedItem('password') as HTMLInputElement).value,
      acceptedTerms: (form.elements.namedItem('terms') as HTMLInputElement | null)?.checked === true,
    }, requireTerms);
    if (r.status === 'done') {
      leaving = true;
      window.location.assign(r.redirectTo);
      return;
    }
    if (r.status === 'invalid') {
      setErrors(r.errors);
      const n = Object.keys(r.errors).length;
      say(n === 1 ? 'One field needs a fix.' : `${n} fields need a fix.`, true);
    } else if (r.status === 'confirm-email') {
      say(`Confirm your email, then sign in — we'll finish setting up ${r.shopName}.`);
    } else if (r.status === 'finish-setup') {
      say('Account created — sign in to finish setting up your shop.', false, { href: r.signInUrl, label: 'Open the back office' });
    } else {
      say(r.message, true);
      msg.focus();
    }
  } finally {
    inFlight = false;
    if (!leaving) {
      button.disabled = false;
      button.innerHTML = buttonLabel;
    }
  }
});
