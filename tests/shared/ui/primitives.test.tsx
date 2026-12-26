import { render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { BrandMark, Button, Chip, Icon } from '../../../src/ui';

describe('ui primitives', () => {
  it('primary Button uses primary tokens and defaults to type=button', () => {
    render(<Button variant="primary">Pay</Button>);
    const b = screen.getByRole('button', { name: 'Pay' });
    expect(b).toHaveClass('bg-primary', 'text-on-primary');
    expect(b).toHaveAttribute('type', 'button');
  });

  it('disabled Button dims', () => {
    render(<Button disabled>Nope</Button>);
    expect(screen.getByRole('button', { name: 'Nope' })).toHaveClass('disabled:opacity-40');
  });

  it('disabled primary Button turns neutral instead of dimming lime', () => {
    render(<Button variant="primary" disabled>Pay later</Button>);
    expect(screen.getByRole("button", { name: "Pay later" })).toHaveClass('disabled:bg-surface', 'disabled:text-ink-3', 'disabled:opacity-100');
  });

  it('selected Chip is pressed and inverted', () => {
    render(<Chip selected>All</Chip>);
    const c = screen.getByRole('button', { name: 'All' });
    expect(c).toHaveAttribute('aria-pressed', 'true');
    expect(c).toHaveClass('bg-ink');
  });

  it('BrandMark renders the three spec paths', () => {
    const { container } = render(<BrandMark />);
    expect([...container.querySelectorAll('path')].map((p) => p.getAttribute('d'))).toEqual([
      'M14 16h100l-18 18H77v66H51V34H32z',
      'M14 16h46L42 34H32z',
      'M77 34h19L78 50H77z',
    ]);
    expect(screen.getByLabelText('TenzPOS')).toBeInTheDocument();
  });

  it('Icon is hidden unless titled', () => {
    const { container, rerender } = render(<Icon name="sell" />);
    expect(container.querySelector('svg')).toHaveAttribute('aria-hidden', 'true');
    rerender(<Icon name="sell" title="Sell" />);
    expect(screen.getByRole('img', { name: 'Sell' })).toBeInTheDocument();
  });
});
