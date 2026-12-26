/** What happened and what to do, in plain words, for every answer the server can give. */
export const MESSAGES: Record<string, string> = {
  rate_limited: 'Too many requests from this table. Wait a minute and try again.',
  unavailable: 'Ordering is not available right now. Please order with our staff at the counter.',
  too_many: 'Too many tries from this table. Wait a few minutes and send again, or order at the counter.',
  too_many_waiting: 'This table already has orders waiting for staff. Wait for one to be accepted, then send this one.',
  sold_out: 'Something in your order just sold out. We updated the menu, so check your order and send it again.',
  item_unavailable: 'Something in your order is no longer on the menu. We updated the menu, so check your order and send it again.',
  prices_changed: 'Prices changed while you were choosing. Check the new total and send your order again.',
  too_many_lines: 'This order has too many different items. Remove some, or send it as two orders.',
  bad_quantity: 'One quantity is too high. Lower it and send again.',
  item_quantity: 'One item has a minimum or maximum quantity. Change its quantity and send again.',
  bad_request: 'We could not read this order. Reload the page and choose your items again.',
  request_reused: 'This order was already sent with other items. Press Send order again to send it as a new order.',
};

export const UNREACHABLE =
  'We could not reach the shop. Check your internet connection and press Send order again. Your order will not be sent twice.';

export const messageFor = (code: string): string => MESSAGES[code] ?? 'Something went wrong. Please order with our staff at the counter.';
