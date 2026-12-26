import type { ButtonHTMLAttributes } from 'react';

export function Chip({
  selected = false,
  type = 'button',
  className = '',
  ...rest
}: ButtonHTMLAttributes<HTMLButtonElement> & { selected?: boolean }) {
  const tone = selected ? 'bg-ink text-canvas border-ink' : 'border-line text-ink-2 hover:bg-surface';
  return (
    <button
      type={type}
      aria-pressed={selected}
      className={`min-h-12 rounded-xl border px-4 active:translate-y-px ${tone} ${className}`.trim()}
      {...rest}
    />
  );
}
