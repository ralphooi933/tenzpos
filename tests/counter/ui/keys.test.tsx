import { cleanup, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { useRef } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Dialog } from '../../../src/counter/ui/components/Dialog';
import { NumberPad } from '../../../src/counter/ui/components/NumberPad';
import { PinPad } from '../../../src/counter/ui/components/PinPad';
import { useEnterKey } from '../../../src/counter/ui/useKeys';

afterEach(cleanup);

function Till({ pay, box, onClose }: { pay: () => void; box?: boolean; onClose?: () => void }) {
  const ref = useRef<HTMLDivElement>(null);
  useEnterKey(ref, pay);
  return (
    <div ref={ref}>
      <input aria-label="Search" />
      <button type="button">Tile</button>
      {box && (
        <Dialog title="Box" onClose={onClose}>
          x
        </Dialog>
      )}
    </div>
  );
}

describe('keyboard on a computer', () => {
  it('pays on Enter, but not from a text box, a held key, or under an open box', async () => {
    const user = userEvent.setup();
    const pay = vi.fn();
    const view = render(<Till pay={pay} />);
    await user.keyboard('{Enter}');
    expect(pay).toHaveBeenCalledTimes(1);
    await user.type(screen.getByLabelText('Search'), '{Enter}');
    await user.keyboard('{Enter>3/}');
    expect(pay).toHaveBeenCalledTimes(1);
    const onClose = vi.fn();
    view.rerender(<Till pay={pay} box onClose={onClose} />);
    await user.keyboard('{Enter}{Escape}');
    expect(pay).toHaveBeenCalledTimes(1);
    expect(onClose).toHaveBeenCalledOnce();
  });

  it('types a PIN and an amount', async () => {
    const user = userEvent.setup();
    const submit = vi.fn(async () => undefined);
    const view = render(<PinPad onSubmit={submit} />);
    await user.keyboard('12345{Backspace}56');
    expect(submit).toHaveBeenCalledExactlyOnceWith('123456');
    view.unmount();
    const change = vi.fn();
    render(<NumberPad value={5} onChange={change} />);
    await user.keyboard('0{Backspace}');
    expect(change.mock.calls).toEqual([[50], [0]]);
  });

  it('types into the box on top only', async () => {
    const user = userEvent.setup();
    const under = vi.fn(async () => undefined);
    const over = vi.fn(async () => undefined);
    render(
      <>
        <PinPad onSubmit={under} />
        <Dialog title="Owner PIN">
          <PinPad onSubmit={over} />
        </Dialog>
      </>,
    );
    await user.keyboard('111111');
    expect(over).toHaveBeenCalledOnce();
    expect(under).not.toHaveBeenCalled();
  });
});
