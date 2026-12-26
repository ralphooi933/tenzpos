import { validateConditionForm, type ConditionForm } from '../../promotions/campaignForm';
import { type CatalogData } from '../../services/catalog';
import { Button, errorBoxClass } from '../../../ui';
import { ConditionCard } from './ConditionCard';

export function DiscountStep({ conds, catalog, openKeys, errors, showErrors, listError, onAdd, onToggle, onChange, onMove, onRemove }: {
  conds: ConditionForm[];
  catalog: CatalogData | null;
  openKeys: string[];
  errors: Array<ReturnType<typeof validateConditionForm>>;
  showErrors: boolean;
  listError: string | undefined;
  onAdd: () => void;
  onToggle: (key: string) => void;
  onChange: (c: ConditionForm) => void;
  onMove: (index: number, dir: -1 | 1) => void;
  onRemove: (index: number) => void;
}) {
  return (
    <>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <p className="text-sm text-ink-2">Each condition is one discount. The till picks the best mix for the customer.</p>
        <Button onClick={onAdd}>+ Add discount condition</Button>
      </div>
      {conds.length === 0 ? (
        <div className="rounded-xl border border-dashed border-line p-6 text-center text-ink-2">
          No discount conditions yet.
        </div>
      ) : (
        <div className="flex flex-col gap-3">
          {conds.map((c, i) => (
            <ConditionCard
              key={c.key}
              form={c}
              index={i}
              total={conds.length}
              catalog={catalog}
              open={openKeys.includes(c.key)}
              errors={errors[i]!}
              showErrors={showErrors}
              onToggle={() => onToggle(c.key)}
              onChange={onChange}
              onMove={(d) => onMove(i, d)}
              onRemove={() => onRemove(i)}
            />
          ))}
        </div>
      )}
      {showErrors && listError ? (
        <p role="alert" className={`text-sm ${errorBoxClass}`}>
          {listError}
        </p>
      ) : null}
    </>
  );
}
