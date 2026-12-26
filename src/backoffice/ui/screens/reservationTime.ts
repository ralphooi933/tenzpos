import { toMyt } from '../../../domain';

export const dayOf = (at: string): string => toMyt(new Date(at)).dateISO;
export const timeOf = (at: string): string => {
  const m = toMyt(new Date(at)).minutes;
  return `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`;
};
