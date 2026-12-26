import { useMemo, useState } from 'react';
import type { CatalogData } from '../../services/catalog';
import type { SetPick } from '../../promotions/campaignForm';
import { inputClass } from '../components/Field';

/** One tree for picking what a discount works on: categories, their items, and an item's variants when it has several. */

export interface TreeVariant { id: string; name: string }
export interface TreeItem { id: string; name: string; variants: TreeVariant[] }
export interface TreeCategory { id: string; name: string; items: TreeItem[] }

export function buildTree(catalog: CatalogData | null): TreeCategory[] {
  if (!catalog) return [];
  const usable = catalog.variants.filter((v) => v.active && !v.isClearance);
  const byItem = new Map<string, TreeVariant[]>();
  for (const v of usable) byItem.set(v.itemId, [...(byItem.get(v.itemId) ?? []), { id: v.id, name: v.name }]);
  return [...catalog.categories]
    .filter((c) => c.active)
    .sort((a, b) => a.sortOrder - b.sortOrder || a.name.localeCompare(b.name))
    .map((c) => ({
      id: c.id,
      name: c.name,
      items: catalog.items
        .filter((i) => i.active && i.categoryId === c.id && (byItem.get(i.id)?.length ?? 0) > 0)
        .sort((a, b) => a.sortOrder - b.sortOrder || a.name.localeCompare(b.name))
        .map((i) => ({ id: i.id, name: i.name, variants: byItem.get(i.id)! })),
    }));
}

const leavesOfItem = (i: TreeItem): string[] => i.variants.map((v) => v.id);
const leavesOfCategory = (c: TreeCategory): string[] => c.items.flatMap(leavesOfItem);

/** Every variant the pick covers: the ones named, plus all of a chosen category. */
export function checkedLeaves(value: SetPick, tree: TreeCategory[]): Set<string> {
  const out = new Set(value.variantIds);
  for (const c of tree) if (value.categoryIds.includes(c.id)) for (const id of leavesOfCategory(c)) out.add(id);
  return out;
}

/** The saved shape: a fully checked category is saved as the category, anything else as its variants. */
export function toPick(leaves: Set<string>, tree: TreeCategory[], prev: SetPick): SetPick {
  const known = new Set(tree.flatMap(leavesOfCategory));
  const withLeaves = new Set(tree.filter((c) => leavesOfCategory(c).length > 0).map((c) => c.id));
  const wholeIds = tree.filter((c) => withLeaves.has(c.id) && leavesOfCategory(c).every((id) => leaves.has(id))).map((c) => c.id);
  const whole = new Set(wholeIds);
  const covered = new Set(tree.filter((c) => whole.has(c.id)).flatMap(leavesOfCategory));
  return {
    // Ids the tree cannot show (a category with no items, a hidden variant) are kept as they were.
    categoryIds: [...wholeIds, ...prev.categoryIds.filter((id) => !withLeaves.has(id))],
    variantIds: [...known].filter((id) => leaves.has(id) && !covered.has(id)).concat(prev.variantIds.filter((id) => !known.has(id))),
  };
}

type State = 'checked' | 'mixed' | 'unchecked';
const stateOf = (ids: string[], on: Set<string>): State => {
  const n = ids.filter((id) => on.has(id)).length;
  return n === 0 ? 'unchecked' : n === ids.length ? 'checked' : 'mixed';
};

function Box({ label, state, onToggle }: { label: string; state: State; onToggle(): void }) {
  return (
    <input
      type="checkbox"
      aria-label={label}
      className="size-5 shrink-0"
      checked={state === 'checked'}
      ref={(el) => {
        if (el) el.indeterminate = state === 'mixed';
      }}
      onChange={onToggle}
    />
  );
}

function Chevron({ open, label, onClick }: { open: boolean; label: string; onClick(): void }) {
  return (
    <button
      type="button"
      aria-expanded={open}
      aria-label={`${open ? 'Collapse' : 'Expand'} ${label}`}
      onClick={onClick}
      className="flex size-10 shrink-0 items-center justify-center rounded text-xs text-ink-3 hover:bg-raised"
    >
      <span aria-hidden="true">{open ? '▾' : '▸'}</span>
    </button>
  );
}

const rowClass = 'flex min-h-10 items-center gap-2 rounded px-1 hover:bg-raised';

export function CategoryItemTree({
  label,
  value,
  onChange,
  catalog,
}: {
  label: string;
  value: SetPick;
  onChange(v: SetPick): void;
  catalog: CatalogData | null;
}) {
  const tree = useMemo(() => buildTree(catalog), [catalog]);
  const [query, setQuery] = useState('');
  const [opened, setOpened] = useState<Record<string, boolean>>({});
  const q = query.trim().toLowerCase();
  const on = checkedLeaves(value, tree);
  const hit = (s: string): boolean => s.toLowerCase().includes(q);

  const setLeaves = (ids: string[], checked: boolean): void => {
    const next = new Set(on);
    for (const id of ids) {
      if (checked) next.add(id);
      else next.delete(id);
    }
    onChange(toPick(next, tree, value));
  };
  const toggleOpen = (key: string, now: boolean): void => setOpened((o) => ({ ...o, [key]: !now }));
  const isOpen = (key: string): boolean => q !== '' || (opened[key] ?? false);

  // What the search leaves showing: a matching category or item brings everything beneath it.
  const shown = tree
    .map((c) => {
      if (q === '' || hit(c.name)) return c;
      const items = c.items
        .map((i) => (hit(i.name) ? i : { ...i, variants: i.variants.filter((v) => hit(v.name)) }))
        .filter((i) => i.variants.length > 0);
      return items.length > 0 ? { ...c, items } : null;
    })
    .filter((c): c is TreeCategory => c !== null);
  const hasWholeCategory = value.categoryIds.length > 0;

  return (
    <div role="group" aria-label={`${label} choices`} className="rounded-lg border border-line bg-canvas p-3">
      <div className="mb-2 flex flex-wrap items-center gap-2">
        <input
          type="search"
          aria-label={`Search ${label}`}
          placeholder="Search items or categories"
          className={`${inputClass} min-h-10 min-w-0 flex-1`}
          value={query}
          onChange={(e) => setQuery(e.target.value)}
        />
        <button type="button" className="min-h-10 px-2 text-sm font-medium text-ink-2 underline hover:text-ink" onClick={() => onChange({ categoryIds: tree.map((c) => c.id), variantIds: [] })}>
          Select all
        </button>
        <button type="button" className="min-h-10 px-2 text-sm font-medium text-ink-2 underline hover:text-ink" onClick={() => onChange({ categoryIds: [], variantIds: [] })}>
          Clear
        </button>
      </div>
      <ul className="max-h-72 overflow-y-auto">
        {shown.map((c) => {
          const cLeaves = leavesOfCategory(c);
          const full = tree.find((x) => x.id === c.id)!;
          const fullLeaves = leavesOfCategory(full);
          const cState: State = fullLeaves.length === 0 ? (value.categoryIds.includes(c.id) ? 'checked' : 'unchecked') : stateOf(fullLeaves, on);
          const cOpen = isOpen(`c-${c.id}`);
          return (
            <li key={c.id}>
              <div className={rowClass}>
                <Chevron open={cOpen} label={c.name} onClick={() => toggleOpen(`c-${c.id}`, cOpen)} />
                <Box
                  label={c.name}
                  state={cState}
                  onToggle={() =>
                    fullLeaves.length === 0
                      ? onChange({ ...value, categoryIds: value.categoryIds.includes(c.id) ? value.categoryIds.filter((x) => x !== c.id) : [...value.categoryIds, c.id] })
                      : setLeaves(fullLeaves, cState !== 'checked')
                  }
                />
                <span className="font-medium">{c.name}</span>
                <span className="text-sm text-ink-3">
                  {full.items.length} {full.items.length === 1 ? 'item' : 'items'}
                </span>
              </div>
              {cOpen ? (
                <ul className="ml-10">
                  {c.items.map((i) => {
                    const fullItem = full.items.find((x) => x.id === i.id)!;
                    const ids = leavesOfItem(fullItem);
                    const multi = fullItem.variants.length > 1;
                    const iState = stateOf(ids, on);
                    const iOpen = multi && isOpen(`i-${i.id}`);
                    return (
                      <li key={i.id}>
                        <div className={rowClass}>
                          {multi ? <Chevron open={iOpen} label={i.name} onClick={() => toggleOpen(`i-${i.id}`, iOpen)} /> : <span className="size-10 shrink-0" aria-hidden="true" />}
                          <Box label={i.name} state={iState} onToggle={() => setLeaves(ids, iState !== 'checked')} />
                          <span>{i.name}</span>
                        </div>
                        {iOpen ? (
                          <ul className="ml-10">
                            {i.variants.map((v) => (
                              <li key={v.id} className={rowClass}>
                                <Box label={`${i.name} – ${v.name}`} state={on.has(v.id) ? 'checked' : 'unchecked'} onToggle={() => setLeaves([v.id], !on.has(v.id))} />
                                <span>{v.name}</span>
                              </li>
                            ))}
                          </ul>
                        ) : null}
                      </li>
                    );
                  })}
                </ul>
              ) : null}
              {cLeaves.length === 0 && cOpen ? <p className="ml-10 p-2 text-sm text-ink-3">No items yet.</p> : null}
            </li>
          );
        })}
        {shown.length === 0 ? <li className="p-2 text-sm text-ink-3">No match.</li> : null}
      </ul>
      {hasWholeCategory ? <p className="mt-2 text-sm text-ink-2">New items added to a fully ticked category are included.</p> : null}
    </div>
  );
}
