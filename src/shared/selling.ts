// Is someone in the middle of a sale? Background work (the backup) waits while they are.
let cart = false;
let counterShown = true;

/** Set by the Sell screen: there is something in the cart, or a payment is open. */
export const setSelling = (v: boolean): void => {
  cart = v;
};
/** False while another screen covers the counter: a cart left there is not being served. */
export const setCounterShown = (v: boolean): void => {
  counterShown = v;
};
export const isSelling = (): boolean => cart && counterShown;
