import { useCallback, useEffect, useMemo, useState } from 'react';
import { formatRM } from '../../../domain/money';
import { formatIngredientQty, USE_MODES, USE_MODE_LABELS, USE_MODE_SHORT, type UseMode } from '../../../domain/recipes';
import { Badge, Button, errorBoxClass } from '../../../ui';
import {
  applyRecipeCost, deleteRecipe, listIngredients, listRecipes, loadRecipeItems, recipeCostSen, saveRecipe,
  type Ingredient, type Recipe, type RecipeItem,
} from '../../services/ingredients';
import { useBoDeps } from '../BoDepsContext';
import { Field, inputClass } from '../components/Field';
import { SearchSelect } from '../components/SearchSelect';
import { takeRecipeTarget } from '../recipeTarget';
import { reasonOf } from '../errors';

interface Row {
  ingredientId: string;
  qtyText: string;
}

const perText = (soldBy: RecipeItem['soldBy']): string => (soldBy === 'kg' ? 'per kg' : soldBy === '100g' ? 'per 100 g' : 'per piece');

/** The lines as comparable text. The order is ignored: the server may return them in a different order than they were typed. */
const lineKey = (ls: { ingredientId: string; qty: number | null }[]) => JSON.stringify(ls.map((l) => `${l.ingredientId}:${l.qty}`).sort());

function Editor({ item, recipe, ingredients, onSaved, onClose }: {
  item: RecipeItem;
  recipe: Recipe | null;
  ingredients: Ingredient[];
  onSaved: () => Promise<void>;
  onClose: () => void;
}) {
  const deps = useBoDeps();
  const byId = useMemo(() => new Map(ingredients.map((i) => [i.id, i])), [ingredients]);
  const weighed = item.soldBy !== 'unit';
  const [yieldText, setYieldText] = useState(recipe ? String(recipe.yieldQty) : '');
  const [mode, setMode] = useState<UseMode>(recipe?.useMode ?? 'when_baked');
  const [note, setNote] = useState(recipe?.note ?? '');
  const [rows, setRows] = useState<Row[]>(recipe?.lines.map((l) => ({ ingredientId: l.ingredientId, qtyText: String(l.qty) })) ?? []);
  const [error, setError] = useState<string | null>(null);
  const [info, setInfo] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const whole = (t: string): number | null => (/^[0-9]+$/.test(t.trim()) && Number(t) >= 1 ? Number(t) : null);
  const yieldQty = whole(yieldText);
  const lines = rows.map((r) => ({ ingredientId: r.ingredientId, qty: whole(r.qtyText) }));
  const live = yieldQty !== null && lines.length > 0 && lines.every((l) => l.qty !== null)
    ? recipeCostSen({ yieldQty, lines: lines.map((l) => ({ ingredientId: l.ingredientId, qty: l.qty! })) }, byId, item.soldBy)
    : null;
  const saved = recipe ? recipeCostSen(recipe, byId, item.soldBy) : null;
  const dirty = !recipe || live !== saved || recipe.yieldQty !== yieldQty || recipe.useMode !== mode || lineKey(recipe.lines) !== lineKey(lines);

  async function run(fn: () => Promise<void>) {
    setError(null);
    setInfo(null);
    setBusy(true);
    try {
      await fn();
    } catch (e) {
      setError(reasonOf(e));
    } finally {
      setBusy(false);
    }
  }

  const save = () => run(async () => {
    if (yieldQty === null) throw new Error(weighed ? 'Enter how many grams the recipe makes' : 'Enter how many pieces the recipe makes');
    if (lines.some((l) => l.qty === null)) throw new Error('Each ingredient needs a whole quantity of at least 1');
    await saveRecipe(deps, {
      variantId: item.variantId, yieldQty, useMode: mode, note, ...(recipe ? { baseVersion: recipe.version } : {}),
      lines: lines.map((l) => ({ ingredientId: l.ingredientId, qty: l.qty! })),
    });
    await onSaved();
    setInfo('Recipe saved.');
  });

  const apply = () => run(async () => {
    const r = await applyRecipeCost(deps, item.variantId);
    await onSaved();
    setInfo(`Item cost set to ${formatRM(r.costSen)} (was ${formatRM(r.previousCostSen)}).`);
  });

  const remove = () => run(async () => {
    await deleteRecipe(deps, item.variantId);
    await onSaved();
    onClose();
  });

  const unused = ingredients.filter((i) => i.active && !rows.some((r) => r.ingredientId === i.id)).map((i) => ({ id: i.id, label: i.name }));

  return (
    <form aria-label={`Recipe for ${item.label}`} noValidate onSubmit={(e) => { e.preventDefault(); void save(); }} className="mt-4 max-w-3xl rounded-2xl border border-line bg-surface p-4">
      <h2 className="text-lg font-bold">Recipe: {item.label}</h2>
      <fieldset className="mt-2">
        <legend className="text-sm font-medium text-ink-2">Ingredients are used</legend>
        {USE_MODES.map((m) => (
          <label key={m} className="flex min-h-10 items-center gap-2 text-sm">
            <input type="radio" name="use-mode" className="size-5" checked={mode === m} onChange={() => setMode(m)} />
            {USE_MODE_LABELS[m]}
          </label>
        ))}
        {mode === 'when_sold' ? (
          <p className="text-xs text-ink-3">Made to order: this item has no baked stock to count, so it is left out of the low and negative stock lists.</p>
        ) : null}
      </fieldset>
      <div className="mt-3 max-w-xs">
        <Field label={weighed ? 'This recipe makes (grams)' : 'This recipe makes (pieces)'}>
          <input className={inputClass} inputMode="numeric" value={yieldText} onChange={(e) => setYieldText(e.target.value)} />
        </Field>
      </div>
      <table className="mt-3 w-full text-left text-sm">
        <thead><tr className="border-b border-line text-ink-2"><th className="py-2">Ingredient</th><th>Quantity for the whole recipe</th><th /></tr></thead>
        <tbody>
          {rows.map((r, i) => {
            const ing = byId.get(r.ingredientId);
            return (
              <tr key={r.ingredientId} className="border-b border-line">
                <td className="py-2 font-medium">{ing?.name ?? r.ingredientId}{ing && !ing.active ? <span className="ml-2 text-xs text-ink-3">switched off</span> : null}</td>
                <td>
                  <input
                    aria-label={`Quantity of ${ing?.name ?? r.ingredientId}`} className={`${inputClass} w-32`} inputMode="numeric" value={r.qtyText}
                    onChange={(e) => setRows((rs) => rs.map((x, j) => (j === i ? { ...x, qtyText: e.target.value } : x)))}
                  />
                  <span className="ml-2 text-ink-2">{ing ? (ing.baseUnit === 'piece' ? 'pieces' : ing.baseUnit) : ''}</span>
                </td>
                <td className="text-right"><Button aria-label={`Remove ${ing?.name ?? r.ingredientId}`} onClick={() => setRows((rs) => rs.filter((_, j) => j !== i))}>Remove</Button></td>
              </tr>
            );
          })}
        </tbody>
      </table>
      <div className="mt-2">
        <SearchSelect label="Add ingredient" options={unused} value={null} onChange={(id) => setRows((rs) => [...rs, { ingredientId: id, qtyText: '' }])} />
      </div>
      <Field label="Note"><input className={inputClass} value={note} onChange={(e) => setNote(e.target.value)} /></Field>
      <div className="mt-3 rounded-xl border border-line p-3 text-sm" aria-label="Recipe cost">
        <p>Recipe cost {perText(item.soldBy)}: <strong>{live === null ? 'not worked out yet' : formatRM(live)}</strong></p>
        <p>Item cost now: <strong>{formatRM(item.costSen)}</strong></p>
        <p className="text-xs text-ink-3">Reports keep using the item cost. The button below copies the saved recipe cost to the item.</p>
        <Button className="mt-2" disabled={busy || !recipe || dirty || saved === null} onClick={() => void apply()}>Set item cost from recipe</Button>
      </div>
      <div className="mt-3 flex flex-wrap items-center gap-3">
        <Button type="submit" variant="primary" disabled={busy}>Save recipe</Button>
        <Button onClick={onClose}>Close</Button>
        {recipe ? <Button disabled={busy} onClick={() => void remove()}>Delete recipe</Button> : null}
        {info ? <p role="status" className="text-sm text-ink-2">{info}</p> : null}
        {error ? <p role="alert" className={`text-sm ${errorBoxClass}`}>{error}</p> : null}
      </div>
    </form>
  );
}

/** Stock > Recipes: every item with a recipe, its cost per piece next to the item cost, and the recipe editor. */
export function Recipes() {
  const deps = useBoDeps();
  const [items, setItems] = useState<RecipeItem[] | null>(null);
  const [recipes, setRecipes] = useState<Recipe[]>([]);
  const [ingredients, setIngredients] = useState<Ingredient[]>([]);
  const [selected, setSelected] = useState<string | null>(() => takeRecipeTarget());
  const [error, setError] = useState<string | null>(null);

  const reload = useCallback(async () => {
    const [it, rc, ing] = await Promise.all([loadRecipeItems(deps), listRecipes(deps), listIngredients(deps)]);
    setItems(it);
    setRecipes(rc);
    setIngredients(ing);
  }, [deps]);
  useEffect(() => {
    reload().catch((e: unknown) => setError(reasonOf(e)));
  }, [reload]);

  const byId = useMemo(() => new Map(ingredients.map((i) => [i.id, i])), [ingredients]);
  if (!items) {
    return <section><h1 className="text-[26px] font-[750] tracking-tight">Recipes</h1>{error ? <p role="alert" className={`mt-2 ${errorBoxClass}`}>{error}</p> : <p className="mt-2 text-ink-2">Loading...</p>}</section>;
  }
  const itemOf = new Map(items.map((i) => [i.variantId, i]));
  const withRecipe = recipes.filter((r) => itemOf.has(r.variantId));
  const current = selected ? itemOf.get(selected) ?? null : null;
  const haveRecipe = new Set(recipes.map((r) => r.variantId));
  const without = items.filter((i) => i.active && !haveRecipe.has(i.variantId)).map((i) => ({ id: i.variantId, label: i.label }));

  return (
    <section>
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h1 className="text-[26px] font-[750] tracking-tight">Recipes</h1>
        <SearchSelect label="New recipe for" options={without} value={null} onChange={setSelected} />
      </div>
      {error ? <p role="alert" className={`mt-2 ${errorBoxClass}`}>{error}</p> : null}
      {withRecipe.length === 0 ? <p className="mt-3 text-ink-2">No recipes yet.</p> : (
        <table className="mt-3 w-full text-left text-sm">
          <thead>
            <tr className="border-b border-line text-xs uppercase tracking-wide text-ink-3">
              <th className="py-2 font-medium">Item</th><th>Used</th><th className="text-right">Makes</th><th className="text-right">Recipe cost</th><th className="text-right">Item cost</th><th />
            </tr>
          </thead>
          <tbody>
            {withRecipe.map((r) => {
              const it = itemOf.get(r.variantId)!;
              const cost = recipeCostSen(r, byId, it.soldBy);
              return (
                <tr key={r.id} className="border-b border-line-soft hover:bg-surface">
                  <td className="py-2 font-medium">{it.label} <span className="text-xs text-ink-3">{it.sku}</span>{it.madeToOrder ? <span className="ml-2"><Badge tone="neutral">Made to order</Badge></span> : null}</td>
                  <td>{USE_MODE_SHORT[r.useMode]}</td>
                  <td className="text-right tabular-nums">{it.soldBy === 'unit' ? `${r.yieldQty} pcs` : formatIngredientQty(r.yieldQty, 'g')}</td>
                  <td className="text-right tabular-nums">{cost === null ? '' : `${formatRM(cost)} ${perText(it.soldBy)}`}</td>
                  <td className="text-right tabular-nums">{formatRM(it.costSen)}</td>
                  <td className="py-1 text-right"><Button aria-label={`Open recipe ${it.label}`} onClick={() => setSelected(r.variantId)}>Open</Button></td>
                </tr>
              );
            })}
          </tbody>
        </table>
      )}
      {current ? (
        <Editor
          key={current.variantId} item={current} recipe={recipes.find((r) => r.variantId === current.variantId) ?? null} ingredients={ingredients}
          onSaved={reload} onClose={() => setSelected(null)}
        />
      ) : null}
    </section>
  );
}
