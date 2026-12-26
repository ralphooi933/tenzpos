import { GatewayError } from '../data/gateway';

/** An error's own text. A refusal from the server keeps its "rejected: " prefix. */
export const messageOf = (e: unknown): string => (e instanceof Error ? e.message : String(e));

/** Like messageOf, but a refusal from the server shows only its reason. */
export const reasonOf = (e: unknown): string => (e instanceof GatewayError && e.kind === 'rejected' ? e.reason : messageOf(e));

/** Shown when someone else changed the record first: the screen has reloaded it. */
export const CHANGED_ELSEWHERE = 'Changed elsewhere, reloaded';
