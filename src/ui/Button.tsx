import type { ComponentProps } from 'react';

type Variant = 'primary' | 'secondary' | 'ghost' | 'danger';
type Size = 'md' | 'lg' | 'xl' | 'xl-compact' | 'icon' | 'lg-fluid';

const VARIANT: Record<Variant, string> = {
  primary:
    'bg-primary text-on-primary border border-primary-line hover:bg-primary-hover active:bg-primary-press font-bold disabled:bg-raised disabled:text-ink-3 disabled:border-line disabled:opacity-100',
  secondary: 'bg-surface border border-line text-ink hover:bg-raised disabled:opacity-40',
  ghost: 'text-ink-2 hover:bg-surface disabled:opacity-40',
  danger: 'bg-danger-strong text-on-strong hover:brightness-110 disabled:opacity-40',
};
const SIZE: Record<Size, string> = {
  md: 'min-h-12 px-4',
  lg: 'min-h-14 px-5',
  xl: 'min-h-16 px-6 text-xl',
  // Same 64px height as xl, narrower: a secondary action beside a dominant xl button.
  'xl-compact': 'min-h-16 px-4 text-base',
  // Icon-only: a 48px square.
  icon: 'h-12 w-12 p-0',
  // Height follows the viewport (48-64px) so it fits short landscape screens.
  'lg-fluid': 'min-h-[clamp(48px,8vh,64px)] px-5',
};

export function Button({
  variant = 'secondary',
  size = 'md',
  type = 'button',
  className = '',
  ...rest
}: ComponentProps<'button'> & { variant?: Variant; size?: Size }) {
  return (
    <button
      type={type}
      className={`${VARIANT[variant]} ${SIZE[size]} rounded-xl active:translate-y-px disabled:pointer-events-none ${className}`.trim()}
      {...rest}
    />
  );
}
