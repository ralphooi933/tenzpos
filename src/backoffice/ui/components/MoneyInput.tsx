import { useEffect, useState } from 'react';
import { parseRM, type Sen } from '../../../domain/money';
import { Field, inputClass } from './Field';

const asText = (sen: Sen | null): string => (sen === null ? '' : (sen / 100).toFixed(2));

/**
 * A ringgit amount typed as people type it. Shows the typed text and an inline error, and reports
 * whole sen, or null while the text is empty or invalid, so a bad amount never reaches the server.
 */
export function MoneyInput({
  value,
  onChange,
  label,
  externalError,
}: {
  value: Sen | null;
  onChange(sen: Sen | null): void;
  label: string;
  /** An error from the form (shown when the box has none of its own). */
  externalError?: string | null;
}) {
  const [text, setText] = useState(asText(value));
  const [touched, setTouched] = useState(false);

  // Follow a value changed from outside (a form reset), but never fight what is being typed.
  useEffect(() => {
    if (value !== null && value !== parseRM(text)) setText(asText(value));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [value]);

  const empty = text.trim() === '';
  const error = empty
    ? touched
      ? 'Amount is required'
      : null
    : parseRM(text) === null
      ? 'Enter an amount like 4.50'
      : null;

  return (
    <Field label={label} error={error ?? externalError}>
      <input
        type="text"
        inputMode="decimal"
        className={inputClass}
        value={text}
        aria-invalid={error ?? externalError ? 'true' : undefined}
        onChange={(e) => {
          setTouched(true);
          setText(e.target.value);
          onChange(parseRM(e.target.value));
        }}
        onBlur={() => setTouched(true)}
      />
    </Field>
  );
}
