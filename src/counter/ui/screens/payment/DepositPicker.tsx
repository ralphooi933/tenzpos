import { formatRM, splitDeposit } from '../../../../domain';
import { Chip } from '../../../../ui';
import type { useHeldDeposit } from './useHeldDeposit';

/** The deposit chips, and how the chosen one divides the total. */
export function DepositPicker({
  deposit: { deposits, held, tooSmall, choose },
  split,
  pending,
}: {
  deposit: ReturnType<typeof useHeldDeposit>;
  split: ReturnType<typeof splitDeposit> | null;
  pending: boolean;
}) {
  return (
    <>
      {deposits.length > 0 && (
        <div role="group" aria-label="Reservation deposit" className="flex flex-wrap gap-2">
          {deposits.map((d) => (
            <Chip
              key={d.deposit.id}
              selected={held?.deposit.id === d.deposit.id}
              disabled={pending || tooSmall(d.deposit.sen)}
              onClick={() => choose(held?.deposit.id === d.deposit.id ? null : d.deposit.id)}
              className="text-base font-semibold disabled:opacity-40"
            >
              Deposit {formatRM(d.deposit.sen)} · {d.reservation.name}
            </Chip>
          ))}
        </div>
      )}
      {split && (
        <p data-testid="deposit-split" className="text-lg text-ink">
          Deposit pays {formatRM(split.appliedSen)}. To pay now: <b>{formatRM(split.dueSen)}</b>.
          {split.returnedSen > 0 && ` Give back ${formatRM(split.returnedSen)} of the deposit, the way it was paid.`}
        </p>
      )}
    </>
  );
}
