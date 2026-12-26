import { useState } from 'react';
import {
  formatRM,
  formatRate,
  formatWeight,
  isValidWeightG,
  MAX_WEIGHT_G,
  parseWeightInput,
  weightAmountSen,
  type Sen,
  type Variant,
} from '../../../domain';
import { Button, inputClass, errorBoxClass } from '../../../ui';
import { getScale } from '../../scale';
import { Dialog } from './Dialog';
import { NumberPad } from './NumberPad';

/** What the cashier is asked for: a price (open-price item) or a weight (sold by weight). */
export type EntryMode = 'price' | 'weight';

/** The first problem with a typed open price, or null. The server's own limits are checked again when the sale is priced. */
export function openPriceProblem(v: Pick<Variant, 'openPriceMinSen' | 'openPriceMaxSen'>, sen: Sen): string | null {
  // 0 is a price (a free item) unless the variant has a minimum; only a negative or fractional amount is never one.
  if (!Number.isInteger(sen) || sen < 0) return 'Enter the price';
  if (v.openPriceMinSen != null && sen < v.openPriceMinSen) return `Price must be at least ${formatRM(v.openPriceMinSen)}`;
  if (v.openPriceMaxSen != null && sen > v.openPriceMaxSen) return `Price must be at most ${formatRM(v.openPriceMaxSen)}`;
  return null;
}

/**
 * The price keypad of an open-price item, or the weight screen of an item sold by weight (typed grams or kilos, and a
 * "Read scale" button when a scale is connected). Confirms with the amount; the caller puts the line in the cart.
 */
export function AmountEntryDialog({
  mode,
  name,
  variant,
  onConfirm,
  onCancel,
}: {
  mode: EntryMode;
  name: string;
  variant: Variant;
  onConfirm: (value: number) => void;
  onCancel: () => void;
}) {
  const [price, setPrice] = useState<Sen>(0);
  const [text, setText] = useState('');
  const [error, setError] = useState<string | null>(null);
  const scale = getScale();
  const soldBy = variant.soldBy ?? 'unit';
  const grams = parseWeightInput(text);
  const weightOk = grams !== null && isValidWeightG(grams);
  const priceProblem = mode === 'price' ? openPriceProblem(variant, price) : null;

  function confirm() {
    setError(null);
    if (mode === 'price') {
      if (priceProblem) return setError(priceProblem);
      return onConfirm(price);
    }
    if (!weightOk) return setError(`Enter a weight from 1 g to ${MAX_WEIGHT_G / 1000} kg`);
    onConfirm(grams!);
  }

  async function readScale() {
    setError(null);
    try {
      const g = await scale!.readGrams();
      setText(String(g));
    } catch {
      setError('Could not read the scale. Type the weight instead.');
    }
  }

  return (
    <Dialog title={name} size={mode === 'price' ? 'md' : 'lg'} onClose={onCancel}>
      {mode === 'price' ? (
        <div className="flex flex-col items-center gap-3">
          <p className="text-lg text-ink-2">Enter the price</p>
          <NumberPad value={price} onChange={setPrice} />
          {(variant.openPriceMinSen != null || variant.openPriceMaxSen != null) && (
            <p className="text-base text-ink-3">
              {variant.openPriceMinSen != null && `From ${formatRM(variant.openPriceMinSen)}`}
              {variant.openPriceMinSen != null && variant.openPriceMaxSen != null && ' to '}
              {variant.openPriceMaxSen != null && (variant.openPriceMinSen != null ? formatRM(variant.openPriceMaxSen) : `Up to ${formatRM(variant.openPriceMaxSen)}`)}
            </p>
          )}
        </div>
      ) : (
        <div className="flex flex-col gap-3">
          <p className="text-lg text-ink-2">Price {formatRate(variant.priceSen, soldBy)}</p>
          <input
            type="text"
            inputMode="decimal"
            aria-label="Weight"
            placeholder="Weight, e.g. 350 or 1.2kg"
            value={text}
            autoFocus
            onChange={(e) => setText(e.target.value)}
            className={`${inputClass} w-full text-2xl`}
          />
          <p data-testid="weight-preview" className="min-h-8 text-xl font-semibold text-ink">
            {weightOk ? `${formatWeight(grams!)} = ${formatRM(weightAmountSen(variant.priceSen, grams!, soldBy))}` : ''}
          </p>
          {scale && (
            <Button onClick={() => void readScale()} className="text-lg font-semibold">
              Read scale
            </Button>
          )}
          <p className="text-sm text-ink-3">Type grams (350) or kilos (1.25kg).</p>
        </div>
      )}
      <p role="alert" className={`mt-2 min-h-6 text-lg font-medium ${error ? errorBoxClass : ''}`}>
        {error}
      </p>
      <div className="mt-2 flex gap-3">
        <Button onClick={onCancel} className="flex-1 text-lg font-semibold">
          Cancel
        </Button>
        <Button variant="primary" size="xl" onClick={confirm} className="flex-1">
          Add to cart
        </Button>
      </div>
    </Dialog>
  );
}
