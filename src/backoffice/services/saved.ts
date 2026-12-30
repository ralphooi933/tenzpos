// Lost answers. Each filled-in form holds one id (ui/useFormId) until its save is confirmed, and sends it with the save.
// The server does that id once; when it had already done it, the screen says so instead of pretending.
import { ValidationError } from '../../counter/services/errors';
import { formatMytDateTime } from '../format';

/** Nothing was added now: an earlier save from this form went through. */
export class AlreadySaved extends ValidationError {}

export const alreadySaved = (at: unknown, what = 'This'): AlreadySaved =>
  new AlreadySaved(`${what} was already saved${typeof at === 'string' ? ` at ${formatMytDateTime(at)}` : ''}. Nothing was added again. If this is a new one, save again.`);

export const EARLIER_SAVE = 'An earlier save from this form already went through, with other figures. Nothing was added now. Check the history, then save again if this is a new one.';
