import { cleanup, render, screen, fireEvent } from '@testing-library/react';
import { useState } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { DateField } from '../../../src/shared/DateField';
import { pickupTimeOptions, TimeSelect } from '../../../src/shared/TimeSelect';

afterEach(cleanup);

function Harness({ onChange }: { onChange?: (v: string) => void }) {
  const [v, setV] = useState('2026-11-05');
  return (
    <label>
      Pickup date
      <DateField
        value={v}
        onChange={(x) => {
          setV(x);
          onChange?.(x);
        }}
      />
    </label>
  );
}

describe('DateField', () => {
  it('shows the value as dd/mm/yyyy and is found by its label', () => {
    render(<Harness />);
    const input = screen.getByLabelText('Pickup date') as HTMLInputElement;
    expect(input.type).toBe('date');
    expect(input.value).toBe('2026-11-05');
    expect(screen.getByDisplayValue('05/11/2026')).toBeInTheDocument();
  });

  it('reports a change as an ISO day and updates what is shown', () => {
    const onChange = vi.fn();
    render(<Harness onChange={onChange} />);
    fireEvent.change(screen.getByLabelText('Pickup date'), { target: { value: '2026-12-25' } });
    expect(onChange).toHaveBeenCalledWith('2026-12-25');
    expect(screen.getByDisplayValue('25/12/2026')).toBeInTheDocument();
  });

  it('shows a placeholder when empty, and clears an optional date', () => {
    const onChange = vi.fn();
    render(<DateField aria-label="Day" clearable value="2026-11-05" onChange={onChange} />);
    fireEvent.click(screen.getByRole('button', { name: 'Clear date' }));
    expect(onChange).toHaveBeenCalledWith('');
    render(<DateField aria-label="Other" value="" onChange={() => {}} />);
    expect((screen.getAllByPlaceholderText('dd/mm/yyyy')[1] as HTMLInputElement).value).toBe('');
  });
});

describe('TimeSelect', () => {
  it('offers only :00, :15, :30 and :45', () => {
    const options = pickupTimeOptions();
    expect(options).toHaveLength(96);
    expect(options.every((t) => ['00', '15', '30', '45'].includes(t.slice(3)))).toBe(true);
    expect(options[0]).toBe('00:00');
    expect(options.at(-1)).toBe('23:45');
  });

  it('keeps an older odd time selectable so it still displays', () => {
    render(<TimeSelect aria-label="Pickup time" value="10:10" onChange={() => {}} />);
    expect((screen.getByLabelText('Pickup time') as HTMLSelectElement).value).toBe('10:10');
    expect(screen.getByRole('option', { name: '10:15' })).toBeInTheDocument();
  });

  it('reports the chosen time', () => {
    const onChange = vi.fn();
    render(<TimeSelect aria-label="Pickup time" value="" onChange={onChange} />);
    fireEvent.change(screen.getByLabelText('Pickup time'), { target: { value: '09:45' } });
    expect(onChange).toHaveBeenCalledWith('09:45');
  });
});
