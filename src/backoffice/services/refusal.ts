import { ValidationError } from '../../counter/services/errors';
import { GatewayError } from '../data/gateway';

export const NOT_ALLOWED = 'You do not have permission for this.';
export const NOT_ALLOWED_BOOKS = 'You do not have permission for bookkeeping.';

/** Runs a call to the server; a refusal comes back as a sentence to show the person. */
export async function sayRefusal<T>(noPermission: string, work: () => Promise<T>): Promise<T> {
  try {
    return await work();
  } catch (e) {
    if (e instanceof GatewayError && e.kind === 'rejected') {
      const r = e.reason;
      throw new ValidationError(r.startsWith('no permission') ? noPermission : r.charAt(0).toUpperCase() + r.slice(1));
    }
    throw e;
  }
}
