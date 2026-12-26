import { useState } from 'react';
import { afterEach, describe, expect, it } from 'vitest';
import { cleanup, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MoneyInput } from '../../../src/backoffice/ui/components/MoneyInput';

afterEach(cleanup);

function Harness({ initial = null }: { initial?: number | null }) {
  const [v, setV] = useState<number | null>(initial);
  return (
    <>
      <MoneyInput label="Price" value={v} onChange={setV} />
      <output data-testid="sen">{v === null ? 'null' : String(v)}</output>
    </>
  );
}

async function typeInto(text: string) {
  const user = userEvent.setup();
  render(<Harness />);
  const input = screen.getByLabelText('Price');
  await user.clear(input);
  if (text !== '') await user.type(input, text);
  return { user, input };
}

describe('MoneyInput', () => {
  it.each([
    ['4.5', '450'],
    ['RM 4.50', '450'],
    [' 12 ', '1200'],
  ])('reads %j as %s sen with no error', async (text, sen) => {
    await typeInto(text);
    expect(screen.getByTestId('sen')).toHaveTextContent(sen);
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it.each(['4,50', '-1', 'abc', '1e3'])('reads %j as null with an inline error', async (text) => {
    await typeInto(text);
    expect(screen.getByTestId('sen')).toHaveTextContent('null');
    expect(screen.getByRole('alert')).toBeInTheDocument();
    expect(screen.getByLabelText('Price')).toHaveAttribute('aria-invalid', 'true');
  });

  it('shows "required" for an empty field only after it was touched', async () => {
    render(<Harness />);
    expect(screen.queryByRole('alert')).toBeNull();
    expect(screen.getByTestId('sen')).toHaveTextContent('null');
    const user = userEvent.setup();
    await user.click(screen.getByLabelText('Price'));
    await user.tab();
    expect(screen.getByRole('alert')).toHaveTextContent(/required/i);
    expect(screen.getByTestId('sen')).toHaveTextContent('null');
  });

  it('shows "required" after typing then clearing', async () => {
    const { input } = await typeInto('5');
    expect(screen.getByTestId('sen')).toHaveTextContent('500');
    const user = userEvent.setup();
    await user.clear(input);
    expect(screen.getByRole('alert')).toHaveTextContent(/required/i);
    expect(screen.getByTestId('sen')).toHaveTextContent('null');
  });

  it('starts from a given value as ringgit text', () => {
    render(<Harness initial={450} />);
    expect(screen.getByLabelText('Price')).toHaveValue('4.50');
  });
});
