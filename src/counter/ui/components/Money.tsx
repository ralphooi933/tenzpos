import { formatRM, type Sen } from '../../../domain';

export function Money({ sen, className = '' }: { sen: Sen; className?: string }) {
  return <span className={`tabular-nums ${className}`}>{formatRM(sen)}</span>;
}
