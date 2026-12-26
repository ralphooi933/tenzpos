import { formatDateDMY } from '../../../domain';

export const showDay = (iso: string | null): string => (iso ? formatDateDMY(iso.slice(0, 10)) : '');
