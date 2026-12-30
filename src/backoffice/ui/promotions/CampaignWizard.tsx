import { useEffect, useRef, useState } from 'react';
import { todayMyt } from '../../format';
import { fromCampaign, fromCondition, hasErrors, newCampaignForm, newCondition, toCampaignInput, toConditionInput, validateConditionForm, validateGeneral, validateTerms, type CampaignForm, type ConditionForm } from '../../promotions/campaignForm';
import { loadCatalog, type CatalogData } from '../../services/catalog';
import { saveCampaign, type CampaignWithConditions } from '../../services/promotions';
import { useBoDeps } from '../BoDepsContext';
import { useFormId } from '../useFormId';
import { ConfirmDialog } from '../components/ConfirmDialog';
import { Button, errorBoxClass } from '../../../ui';
import { TypePicker } from './ConditionCard';
import { SummaryPanel } from './SummaryPanel';
import { reasonOf } from '../errors';
import { DiscountStep } from './DiscountStep';
import { GeneralStep } from './GeneralStep';
import { TermsStep } from './TermsStep';

const STEPS = ['General information', 'Discount', 'Terms & conditions'] as const;

/**
 * The three-step campaign wizard: General information, Discount, Terms & conditions. Everything
 * lives here, so Back and Next keep what was typed. Save validates it all; Save as draft keeps
 * incomplete work.
 */
export function CampaignWizard({
  existing,
  focusAnalytics,
  onClose,
}: {
  /** The saved campaign to edit, or null for a new one. */
  existing: CampaignWithConditions | null;
  focusAnalytics?: boolean;
  /** Leaves the wizard; `message` is set after a save. */
  onClose(message?: string): void;
}) {
  const deps = useBoDeps();
  // A new campaign has its id from the start: saving again after a lost answer changes that one instead of adding another.
  const [newId] = useFormId();
  const [init] = useState(() => {
    const form = existing ? fromCampaign(existing.campaign) : newCampaignForm(todayMyt(deps));
    const conds = existing ? existing.conditions.map(fromCondition) : [];
    return { form, conds, json: JSON.stringify({ form, conds }) };
  });
  const [form, setForm] = useState<CampaignForm>(init.form);
  // A new campaign starts On; an existing one (a duplicate is saved Off) keeps its state until the owner flips it.
  const [active, setActive] = useState<boolean>(existing ? existing.campaign.active : true);
  const [conds, setConds] = useState<ConditionForm[]>(init.conds);
  const [step, setStep] = useState(0);
  const [shown, setShown] = useState([false, false, false]);
  const [openKeys, setOpenKeys] = useState<string[]>([]);
  const [picking, setPicking] = useState(false);
  const [removing, setRemoving] = useState<number | null>(null);
  const [leaving, setLeaving] = useState(false);
  const [catalog, setCatalog] = useState<CatalogData | null>(null);
  const [busy, setBusy] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [banner, setBanner] = useState<string | null>(null);

  const headingRef = useRef<HTMLHeadingElement>(null);
  const analyticsRef = useRef<HTMLElement>(null);
  const firstRender = useRef(true);

  useEffect(() => {
    let live = true;
    loadCatalog(deps).then(
      (c) => live && setCatalog(c),
      () => live && setCatalog({ categories: [], items: [], variants: [], addons: [] }),
    );
    return () => {
      live = false;
    };
  }, [deps]);

  // Moving between steps puts focus on the new step's heading; the first render keeps the browser default (or analytics).
  useEffect(() => {
    if (firstRender.current) {
      firstRender.current = false;
      if (focusAnalytics && analyticsRef.current) {
        analyticsRef.current.focus();
        analyticsRef.current.scrollIntoView?.({ block: 'center' });
      }
      return;
    }
    headingRef.current?.focus();
  }, [step, focusAnalytics]);

  const general = validateGeneral(form);
  const terms = validateTerms(form);
  const condErrors = conds.map(validateConditionForm);
  const listError = conds.length === 0 ? 'Add at least one discount condition' : undefined;
  const counts = [
    Object.keys(general).length,
    condErrors.reduce((n, e) => n + Object.keys(e).length, 0) + (listError ? 1 : 0),
    Object.keys(terms).length,
  ];
  const total = counts[0]! + counts[1]! + counts[2]!;
  const dirty = active !== (existing ? existing.campaign.active : true) || JSON.stringify({ form, conds }) !== init.json;

  const patch = (p: Partial<CampaignForm>): void => setForm((f) => ({ ...f, ...p }));
  const showStep = (i: number): void => setShown((s) => s.map((v, j) => v || j === i));
  const goTo = (i: number): void => {
    showStep(step);
    setStep(i);
  };

  function addCondition(t: Parameters<typeof newCondition>[0]): void {
    const c = newCondition(t);
    setConds((l) => [...l, c]);
    setOpenKeys((k) => [...k, c.key]);
    setPicking(false);
  }
  const updateCondition = (c: ConditionForm): void => setConds((l) => l.map((x) => (x.key === c.key ? c : x)));
  const move = (i: number, dir: -1 | 1): void =>
    setConds((l) => {
      const j = i + dir;
      if (j < 0 || j >= l.length) return l;
      const next = [...l];
      [next[i], next[j]] = [next[j]!, next[i]!];
      return next;
    });

  async function persist(isDraft: boolean): Promise<void> {
    setBusy(true);
    setSaveError(null);
    try {
      const usable = isDraft ? conds.filter((c) => !hasErrors(validateConditionForm(c))) : conds;
      const saved = await saveCampaign(
        deps,
        { ...toCampaignInput(form, existing?.campaign ?? null, { isDraft, promotionImage: null, active }), ...(existing ? {} : { id: newId }) },
        usable.map(toConditionInput),
        existing ?? undefined,
      );
      const left = conds.length - usable.length;
      onClose(
        isDraft
          ? `Saved ${saved.campaign.name} as a draft${left > 0 ? `. ${left} unfinished discount condition${left === 1 ? ' was' : 's were'} left out` : ''}.`
          : `Saved ${saved.campaign.name}.`,
      );
    } catch (e) {
      setSaveError(reasonOf(e));
    } finally {
      setBusy(false);
    }
  }

  function save(isDraft: boolean): void {
    setShown([true, true, true]);
    setBanner(null);
    const blockers = isDraft ? [counts[0]!, 0, counts[2]!] : counts;
    const firstBad = blockers.findIndex((n) => n > 0);
    if (firstBad >= 0) {
      setStep(firstBad);
      const n = blockers.reduce((a, b) => a + b, 0);
      setBanner(
        isDraft
          ? `A draft still needs a name, valid dates and valid terms (${n} to fix).`
          : `${n} thing${n === 1 ? '' : 's'} to fix before this can be saved. Use Save as draft to keep unfinished work.`,
      );
      return;
    }
    void persist(isDraft);
  }

  const gShown = shown[0] ? general : {};
  const tShown = shown[2] ? terms : {};
  const title = existing ? 'Edit campaign' : 'Create campaign';

  return (
    <section className="flex max-w-6xl flex-col gap-5" aria-label={title}>
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h1 className="text-[26px] font-[750] tracking-tight">{title}</h1>
        <div className="flex items-center gap-3">
          <button
            type="button"
            role="switch"
            aria-checked={active}
            aria-label="Campaign on or off"
            onClick={() => setActive((a) => !a)}
            className={`relative h-8 w-14 shrink-0 rounded-full transition-colors ${active ? 'bg-live' : 'bg-raised ring-1 ring-line'}`}
          >
            <span aria-hidden="true" className={`absolute top-1 size-6 rounded-full bg-ink transition-all ${active ? 'left-7' : 'left-1'}`} />
          </button>
          <span data-testid="active-state" className="w-8 text-sm font-semibold text-ink-2">
            {active ? 'On' : 'Off'}
          </span>
          <Button onClick={() => (dirty ? setLeaving(true) : onClose())}>Cancel</Button>
        </div>
      </div>

      <nav aria-label="Progress">
        <ol className="flex flex-wrap gap-2">
          {STEPS.map((label, i) => (
            <li key={label}>
              <button
                type="button"
                aria-current={i === step ? 'step' : undefined}
                onClick={() => goTo(i)}
                className={`flex min-h-12 items-center gap-3 rounded-xl px-4 text-left active:translate-y-px ${i === step ? 'bg-raised font-bold text-ink' : i < step ? 'text-live hover:bg-surface' : 'text-ink-3 hover:bg-surface'}`}
              >
                <span className={`flex size-7 items-center justify-center rounded-full border text-sm tabular-nums ${i === step ? 'border-ink' : i < step ? 'border-live' : 'border-line'}`}>{i + 1}</span>
                {label}
                {shown[i] && counts[i]! > 0 ? (
                  <span aria-label={`${counts[i]} to fix`} className="rounded-full bg-danger/15 px-2 text-xs font-bold tabular-nums text-danger">
                    {counts[i]}
                  </span>
                ) : null}
              </button>
            </li>
          ))}
        </ol>
      </nav>

      <div className="grid items-start gap-5 lg:grid-cols-[minmax(0,1fr)_21rem]">
        <form
          noValidate
          aria-label={STEPS[step]}
          onSubmit={(e) => e.preventDefault()}
          className="flex flex-col gap-5 rounded-2xl border border-line bg-surface p-6"
        >
          <h2 ref={headingRef} tabIndex={-1} className="text-xl font-bold tracking-tight focus:outline-none">
            {STEPS[step]}
          </h2>

          {step === 0 ? <GeneralStep form={form} patch={patch} errors={gShown} /> : null}
          {step === 1 ? (
            <DiscountStep
              conds={conds}
              catalog={catalog}
              openKeys={openKeys}
              errors={condErrors}
              showErrors={shown[1]!}
              listError={listError}
              onAdd={() => setPicking(true)}
              onToggle={(key) => setOpenKeys((k) => (k.includes(key) ? k.filter((x) => x !== key) : [...k, key]))}
              onChange={updateCondition}
              onMove={move}
              onRemove={setRemoving}
            />
          ) : null}
          {step === 2 ? <TermsStep form={form} patch={patch} errors={tShown} /> : null}
        </form>

        <div className="lg:sticky lg:top-6">
          <SummaryPanel form={form} conditions={conds} savedId={existing?.campaign.id ?? null} analyticsRef={analyticsRef} />
        </div>
      </div>

      {banner ? (
        <p role="alert" className={errorBoxClass}>
          {banner}
        </p>
      ) : null}
      {saveError ? (
        <p role="alert" className={errorBoxClass}>
          {saveError}
        </p>
      ) : null}

      <div className="flex flex-wrap items-center gap-3 border-t border-line pt-4">
        <Button disabled={step === 0} onClick={() => goTo(step - 1)}>
          Back
        </Button>
        {step < 2 ? (
          <Button variant="primary" onClick={() => goTo(step + 1)}>
            Next
          </Button>
        ) : null}
        <span className="flex-1" />
        {total > 0 && shown.some(Boolean) ? <span className="text-sm tabular-nums text-ink-2">{total} to fix</span> : null}
        <Button disabled={busy} onClick={() => save(true)}>
          Save as draft
        </Button>
        <Button variant={step === 2 ? 'primary' : 'secondary'} disabled={busy} onClick={() => save(false)}>
          Save
        </Button>
      </div>

      {picking ? <TypePicker onPick={addCondition} onCancel={() => setPicking(false)} /> : null}
      {removing !== null && conds[removing] ? (
        <ConfirmDialog
          title="Remove discount condition"
          body={`Remove condition ${removing + 1} (${conds[removing]!.name})? It is gone once you save.`}
          onConfirm={() => {
            const gone = conds[removing]!;
            setConds((l) => l.filter((x) => x.key !== gone.key));
            setRemoving(null);
          }}
          onCancel={() => setRemoving(null)}
        />
      ) : null}
      {leaving ? (
        <ConfirmDialog title="Discard changes?" body="You have unsaved changes to this campaign. Leave without saving?" onConfirm={() => onClose()} onCancel={() => setLeaving(false)} />
      ) : null}
    </section>
  );
}
