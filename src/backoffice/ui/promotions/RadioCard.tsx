
export function RadioCard({
  name,
  label,
  hint,
  checked,
  disabled,
  onChange,
}: {
  name: string;
  label: string;
  hint?: string;
  checked: boolean;
  disabled?: boolean;
  onChange?(): void;
}) {
  return (
    <label
      className={`flex min-h-12 items-start gap-3 rounded-xl border p-4 ${
        disabled ? 'cursor-not-allowed border-dashed border-line text-ink-3' : checked ? 'cursor-pointer border-live bg-raised' : 'cursor-pointer border-line bg-surface hover:bg-raised'
      }`}
    >
      <input type="radio" name={name} className="mt-1 size-4" checked={checked} disabled={disabled} onChange={() => onChange?.()} />
      <span>
        <span className="block font-medium">{label}</span>
        {hint ? <span className={`block text-sm ${disabled ? '' : 'text-ink-2'}`}>{hint}</span> : null}
      </span>
    </label>
  );
}
