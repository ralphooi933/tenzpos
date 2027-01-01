import { useCallback, useEffect, useMemo, useState } from 'react';
import type { Variant } from '../../../domain/types';
import type { Item } from '../../../counter/db/schema';
import { loadCatalog, saveItem, type CatalogData } from '../../services/catalog';
import { useBoDeps } from '../BoDepsContext';
import { Button, errorBoxClass, Icon } from '../../../ui';
import { inputClass } from '../components/Field';
import { ItemImportDialog } from '../components/ItemImportDialog';
import { MenuStart } from '../components/MenuStart';
import { ItemPanel } from '../components/ItemPanel';
import { setRecipeTarget } from '../recipeTarget';
import { useRoute } from '../router';
import { reasonOf } from '../errors';
import { reloadingAction } from '../reloadingAction';
import { CategoriesPanel } from './CatalogCategories';
import { CatalogItemRows } from './CatalogItemRows';

const selectClass = `${inputClass} min-h-12`;

type StatusFilter = 'active' | 'hidden' | 'all';

export function Catalog() {
  const deps = useBoDeps();
  const [, go] = useRoute();
  const [data, setData] = useState<CatalogData | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [categoryFilter, setCategoryFilter] = useState('all');
  const [status, setStatus] = useState<StatusFilter>('active');
  const [search, setSearch] = useState('');
  const [showVariants, setShowVariants] = useState(false);
  const [expanded, setExpanded] = useState<Set<string>>(new Set());
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [panel, setPanel] = useState<{ item: Item | null } | null>(null);
  const [showCategories, setShowCategories] = useState(false);
  const [importing, setImporting] = useState(false);

  const reload = useCallback(async () => {
    setData(await loadCatalog(deps));
  }, [deps]);

  useEffect(() => {
    reload().catch((e: unknown) => setError(reasonOf(e)));
  }, [reload]);

  /** Runs one change, reloads, and shows a failure at the top instead of throwing. */
  const run = reloadingAction({ reload, setError, explain: reasonOf });

  const closePanel = useCallback(() => setPanel(null), []);

  const categoryName = useMemo(() => new Map((data?.categories ?? []).map((c) => [c.id, c.name])), [data]);

  // Grouped once, not searched again for every item on each key press.
  const variantsByItem = useMemo(() => {
    const byItem = new Map<string, Variant[]>();
    for (const v of data?.variants ?? []) {
      const of = byItem.get(v.itemId);
      if (of) of.push(v);
      else byItem.set(v.itemId, [v]);
    }
    return byItem;
  }, [data]);

  /** An item's visible base variants, each followed by its clearance version. */
  const variantsOf = useCallback(
    (item: Item): Variant[] => {
      const all = variantsByItem.get(item.id) ?? [];
      const keep = (v: Variant) => v.active || status !== 'active';
      const rows: Variant[] = [];
      for (const base of all.filter((v) => !v.isClearance && keep(v))) {
        rows.push(base);
        const clr = all.find((v) => v.clearanceOfVariantId === base.id);
        if (clr && keep(clr)) rows.push(clr);
      }
      return rows;
    },
    [variantsByItem, status],
  );

  const items = useMemo(() => {
    if (!data) return [];
    const q = search.trim().toLowerCase();
    return data.items
      .filter((i) => (status === 'all' ? true : status === 'active' ? i.active : !i.active))
      .filter((i) => categoryFilter === 'all' || i.categoryId === categoryFilter)
      .filter((i) => {
        if (q === '') return true;
        if (i.name.toLowerCase().includes(q)) return true;
        return (variantsByItem.get(i.id) ?? []).some((v) => v.sku.toLowerCase().includes(q));
      })
      .sort((a, b) => {
        const ca = data.categories.findIndex((c) => c.id === a.categoryId);
        const cb = data.categories.findIndex((c) => c.id === b.categoryId);
        return ca - cb || a.sortOrder - b.sortOrder || a.name.localeCompare(b.name);
      });
  }, [data, variantsByItem, status, categoryFilter, search]);

  if (!data) {
    return (
      <section>
        <h1 className="text-[26px] font-[750] tracking-tight">Items</h1>
        {error ? (
          <p role="alert" className={`mt-2 ${errorBoxClass}`}>
            {error}
          </p>
        ) : (
          <p className="mt-2 text-ink-2">Loading...</p>
        )}
      </section>
    );
  }

  const toggle = (set: Set<string>, id: string): Set<string> => {
    const next = new Set(set);
    if (next.has(id)) next.delete(id);
    else next.add(id);
    return next;
  };

  const allSelected = items.length > 0 && items.every((i) => selected.has(i.id));
  const chosen = items.filter((i) => selected.has(i.id));

  return (
    <section className="flex max-w-6xl flex-col gap-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex items-center gap-3">
          <h1 className="text-[26px] font-[750] tracking-tight">Items</h1>
          <span
            data-testid="item-count"
            aria-label={`${items.length} items`}
            className="rounded-full bg-raised px-3 py-0.5 text-sm font-bold tabular-nums text-ink-2"
          >
            {items.length}
          </span>
        </div>
        <Button variant="primary" onClick={() => setPanel({ item: null })}>
          + Add item
        </Button>
      </div>

      <MenuStart empty={!data.items.some((i) => i.active)} onUpload={() => setImporting(true)} onAdd={() => setPanel({ item: null })} reload={reload} />

      <div className="flex flex-wrap items-end gap-3">
        <label className="flex flex-col gap-1 text-sm font-medium text-ink-2">
          Category
          <select className={selectClass} value={categoryFilter} onChange={(e) => setCategoryFilter(e.target.value)}>
            <option value="all">All</option>
            {data.categories.map((c) => (
              <option key={c.id} value={c.id}>
                {c.name}
              </option>
            ))}
          </select>
        </label>
        <label className="flex flex-col gap-1 text-sm font-medium text-ink-2">
          Status
          <select className={selectClass} value={status} onChange={(e) => setStatus(e.target.value as StatusFilter)}>
            <option value="active">Active</option>
            <option value="hidden">Hidden</option>
            <option value="all">All</option>
          </select>
        </label>
        <label className="flex min-w-56 flex-1 flex-col gap-1 text-sm font-medium text-ink-2">
          Search
          <input
            type="search"
            className={selectClass}
            placeholder="Name or code"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
          />
        </label>
        <label className="flex min-h-12 items-center gap-2 text-sm">
          <input type="checkbox" className="size-5" checked={showVariants} onChange={(e) => setShowVariants(e.target.checked)} />
          Show variants
        </label>
        <Button className="text-sm" aria-expanded={showCategories} onClick={() => setShowCategories(!showCategories)}>
          Categories
        </Button>
        <Button className="text-sm" onClick={() => setImporting(true)}>
          <Icon name="upload" className="mr-2 inline-block h-5 w-5 align-middle" />
          Upload a menu
        </Button>
      </div>

      {importing ? <ItemImportDialog onClose={() => setImporting(false)} onApplied={reload} /> : null}
      {error ? (
        <p role="alert" className={errorBoxClass}>
          {error}
        </p>
      ) : null}

      <CategoriesPanel open={showCategories} categories={data.categories} run={run} />

      {chosen.length > 0 ? (
        <div className="flex items-center gap-3 rounded-2xl border border-line bg-raised px-3 py-2 text-sm">
          <span className="font-medium tabular-nums">{chosen.length} selected</span>
          <Button
            className="text-sm"
            onClick={() =>
              void run(async () => {
                for (const i of chosen) await saveItem(deps, { ...i, active: false, was: i });
              }).then(() => setSelected(new Set()))
            }
          >
            Hide selected
          </Button>
          <Button
            className="text-sm"
            onClick={() =>
              void run(async () => {
                for (const i of chosen) await saveItem(deps, { ...i, active: true, was: i });
              }).then(() => setSelected(new Set()))
            }
          >
            Unhide selected
          </Button>
          <Button className="text-sm" onClick={() => setSelected(new Set())}>
            Clear
          </Button>
        </div>
      ) : null}

      <div className="overflow-x-auto rounded-2xl border border-line">
        <table className="w-full text-left text-base">
          <thead className="border-b border-line text-xs uppercase tracking-wide text-ink-3">
            <tr>
              <th className="w-12 px-3 py-2">
                <input
                  type="checkbox"
                  className="size-5"
                  aria-label="Select all items"
                  checked={allSelected}
                  onChange={() => setSelected(allSelected ? new Set() : new Set(items.map((i) => i.id)))}
                />
              </th>
              <th className="w-16 px-2 py-2">
                <span className="sr-only">Image</span>
              </th>
              <th className="px-2 py-2 font-medium">Code</th>
              <th className="px-2 py-2 font-medium">Product name</th>
              <th className="px-2 py-2 text-right font-medium">Price (RM)</th>
              <th className="px-2 py-2 font-medium">SST</th>
              <th className="px-2 py-2 font-medium">Category</th>
              <th className="px-2 py-2">
                <span className="sr-only">Actions</span>
              </th>
            </tr>
          </thead>
          <tbody className="divide-y divide-line-soft">
            {items.map((item) => (
              <CatalogItemRows
                key={item.id}
                item={item}
                rows={variantsOf(item)}
                variants={variantsByItem.get(item.id) ?? []}
                categoryName={categoryName.get(item.categoryId)}
                expanded={showVariants || expanded.has(item.id)}
                isSelected={selected.has(item.id)}
                onSelect={() => setSelected(toggle(selected, item.id))}
                onExpand={() => setExpanded(toggle(expanded, item.id))}
                onEdit={() => setPanel({ item })}
                onToggleHidden={() => void run(() => saveItem(deps, { ...item, active: !item.active, was: item }))}
                onRecipe={(variantId) => { setRecipeTarget(variantId); go('/stock/recipes'); }}
              />
            ))}
            {items.length === 0 ? (
              <tr>
                <td colSpan={8} className="px-3 py-8 text-center text-ink-3">
                  No items match.
                </td>
              </tr>
            ) : null}
          </tbody>
        </table>
      </div>

      {panel ? (
        <ItemPanel
          key={panel.item?.id ?? 'new'}
          data={data}
          item={panel.item}
          onClose={closePanel}
          onSaved={async () => {
            await reload();
            setPanel(null);
          }}
        />
      ) : null}
    </section>
  );
}
