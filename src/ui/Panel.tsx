import type { ReactNode } from 'react';

export function Panel({
  as: Tag = 'div',
  className = '',
  children,
}: {
  as?: 'div' | 'section' | 'aside';
  className?: string;
  children?: ReactNode;
}) {
  return <Tag className={`bg-surface border border-line rounded-2xl ${className}`.trim()}>{children}</Tag>;
}
