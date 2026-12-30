import { useEffect, useRef, useState, type FormEvent } from 'react';
import type { Variant, ItemAddon } from '../../../domain/types';
import type { Category, Item } from '../../../counter/db/schema';
import {
  DESCRIPTION_MAX,
  NAME_EXTRA_MAX,
  INGREDIENTS_MAX,
  photoProblem,
  saveItemForm,
  itemSnapshot,
  discardPhoto,
  type CatalogData,
} from '../../services/catalog';
import { Button, errorBoxClass } from '../../../ui';
import { useBoDeps } from '../BoDepsContext';
import { useShop } from '../ShopContext';
import { Field, inputClass } from './Field';
import { blobToDataUrl, extOf, resizeImage } from './imageResize';
import { reasonOf } from '../errors';
import { unclearAnswer } from '../../data/gateway';
import { useFormId } from '../useFormId';
import { AddonFields } from './ItemAddons';
import { blankRow, nextKey, rowFromVariant, toVariantInput, validateItem, type AddonRow, type VariantRow } from './itemForm';
import { VariantFields } from './ItemVariants';

/**
 * The right-hand slide-over for adding or editing one item: name, category, ingredients, image,
 * price or variants, add-ons and the SST switch. Esc, Cancel or a tap outside closes it.
 */
export function ItemPanel({
  data,
  item,
  onClose,
  onSaved,
}: {
  data: CatalogData;
  /** The item to edit, or null for a new one. */
  item: Item | null;
  onClose(): void;
  onSaved(): Promise<void> | void;
}) {
  const deps = useBoDeps();
  const { shopId } = useShop();
  const activeCategories: Category[] = data.categories.filter((c) => c.active || c.id === item?.categoryId);

  const [init] = useState(() => {
    const own = item ? data.variants.filter((v) => v.itemId === item.id && !v.isClearance && v.active) : [];
    const clearanceOf = (v: Variant) => data.variants.find((c) => c.clearanceOfVariantId === v.id);
    const rows = own.map((v) => rowFromVariant(v, clearanceOf(v)));
    const archived = item
      ? data.variants
          .filter((v) => v.itemId === item.id && !v.isClearance && !v.active)
          .map((v) => rowFromVariant(v, undefined))
      : [];
    return {
      archived,
      single: rows.length === 1 ? rows[0]! : rows.length === 0 ? blankRow() : null,
      rows: rows.length > 1 ? rows : [],
      addons: item
        ? data.addons
            .filter((a: ItemAddon) => a.itemId === item.id)
            .map((a): AddonRow => ({ key: nextKey(), id: a.id, name: a.name, price: a.priceSen }))
        : [],
    };
  });

  // What the panel opened with: saving is refused if someone else has changed it since.
  const [was] = useState(() => (item ? itemSnapshot(data, item.id) : undefined));
  const [name, setName] = useState(item?.name ?? '');
  const [categoryId, setCategoryId] = useState(item?.categoryId ?? activeCategories[0]?.id ?? '');
  const [ingredients, setIngredients] = useState(item?.ingredients ?? '');
  const [sst, setSst] = useState(item?.sstApplicable !== false);
  const [description, setDescription] = useState(item?.description ?? '');
  const [internalName, setInternalName] = useState(item?.internalName ?? '');
  const [nameAlt, setNameAlt] = useState(item?.nameAlt ?? '');
  const [minQty, setMinQty] = useState(item?.minQty != null ? String(item.minQty) : '');
  const [maxQty, setMaxQty] = useState(item?.maxQty != null ? String(item.maxQty) : '');
  const [photoUrl, setPhotoUrl] = useState<string | null>(item?.photoUrl ?? null);
  const [pending, setPending] = useState<{ blob: Blob; preview: string } | null>(null);
  const [photoError, setPhotoError] = useState<string | null>(null);
  const [single, setSingle] = useState<VariantRow>(init.single ?? blankRow());
  const [rows, setRows] = useState<VariantRow[]>(init.rows);
  const [archived, setArchived] = useState<VariantRow[]>(init.archived);
  const [removed, setRemoved] = useState<string[]>([]);
  const [addons, setAddons] = useState<AddonRow[]>(init.addons);
  const [submitted, setSubmitted] = useState(false);
  const [busy, setBusy] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  const nameRef = useRef<HTMLInputElement>(null);
  const [formId, renewForm] = useFormId();
  // The picture already uploaded for this form, so saving again does not upload it twice.
  const sent = useRef<{ blob: Blob; url: string } | null>(null);

  const variantMode = rows.length > 0;

  useEffect(() => {
    nameRef.current?.focus();
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [onClose]);

  async function pickPhoto(file: File | undefined) {
    if (!file) return;
    const problem = photoProblem(file);
    setPhotoError(problem);
    if (problem) return;
    try {
      const blob = await resizeImage(file);
      setPending({ blob, preview: await blobToDataUrl(blob) });
    } catch (e) {
      setPhotoError(reasonOf(e));
    }
  }

  function addVariant() {
    if (variantMode) {
      setRows([...rows, blankRow()]);
      return;
    }
    // The single price becomes the first variant; the new row is the second.
    const first: VariantRow = single.id || single.price !== null ? { ...single } : blankRow();
    setRows([first, blankRow()]);
  }

  function removeVariant(key: string) {
    const gone = rows.find((r) => r.key === key)!;
    const left = rows.filter((r) => r.key !== key);
    if (left.length === 0) {
      setSingle(gone);
      setRows([]);
      return;
    }
    // A new row taken out again may already have been saved by an attempt whose answer was lost: archive that too.
    setRemoved([...removed, gone.id ?? `${formId}-${gone.key}`]);
    setRows(left);
  }

  /** Brings an archived variant back into the form; it is live again once the item is saved. */
  function restoreVariant(r: VariantRow) {
    setArchived(archived.filter((x) => x.key !== r.key));
    setRemoved(removed.filter((id) => id !== r.id));
    if (variantMode) setRows([...rows, r]);
    else if (single.id || single.price !== null) setRows([single, r]);
    else setSingle(r);
  }

  const patchRow = (r: VariantRow) => setRows(rows.map((x) => (x.key === r.key ? r : x)));

  const trimmedName = name.trim();
  const { errors, hasErrors } = validateItem({ name, categoryId, single, rows, addons, minQty, maxQty });

  async function submit(e: FormEvent) {
    e.preventDefault();
    setSubmitted(true);
    setSaveError(null);
    if (hasErrors) return;
    setBusy(true);
    try {
      let finalPhoto = photoUrl;
      let uploaded: string | null = null;
      if (pending) {
        if (!deps.uploadPhoto) throw new Error('Image upload is not available here');
        if (sent.current?.blob !== pending.blob) sent.current = { blob: pending.blob, url: await deps.uploadPhoto(pending.blob, extOf(pending.blob.type), shopId ?? undefined) };
        finalPhoto = uploaded = sent.current.url;
      }
      // A lone variant is named like the item; an existing one keeps its own name unless it was
      // named like the item and the item is being renamed.
      const singleName =
        single.id && item && single.name !== item.name ? single.name : trimmedName;
      try {
        await saveItemForm(deps, {
          id: item?.id,
          was,
          formId,
          name: trimmedName,
          categoryId,
          ingredients,
          sstApplicable: sst,
          photoUrl: finalPhoto,
          description,
          internalName,
          nameAlt,
          minQty: minQty.trim() === '' ? null : Number(minQty),
          maxQty: maxQty.trim() === '' ? null : Number(maxQty),
          variants: (variantMode ? rows.map((r) => ({ r, name: r.name.trim() })) : [{ r: single, name: singleName }]).map(
            ({ r, name: n }) => ({ ...toVariantInput(r, n), newId: `${formId}-${r.key}` }),
          ),
          removedVariantIds: removed,
          addons: addons.map((a) => ({ id: a.id, newId: `${formId}-${a.key}`, name: a.name.trim(), priceSen: a.price! })),
          });
      } catch (err) {
        // The save was refused after the upload: the new file would stay with nothing pointing at it. After an
        // unclear answer the item may hold it, so nothing is deleted.
        if (!unclearAnswer(err)) {
          await discardPhoto(deps, uploaded);
          sent.current = null;
        }
        throw err;
      }
      // Saved: the photo it replaced (or that was removed) is no longer used.
      if (item?.photoUrl && item.photoUrl !== finalPhoto) await discardPhoto(deps, item.photoUrl);
      renewForm();
      await onSaved();
    } catch (err) {
      setSaveError(reasonOf(err));
    } finally {
      setBusy(false);
    }
  }

  const shown = (msg: string | null) => (submitted ? msg : null);
  const title = item ? 'Edit item' : 'Add item';
  const preview = pending?.preview ?? photoUrl;

  return (
    <div className="fixed inset-0 z-40 flex justify-end">
      <button type="button" aria-label="Close panel" tabIndex={-1} className="absolute inset-0 bg-black/60" onClick={onClose} />
      <form
        role="dialog"
        aria-modal="true"
        aria-label={title}
        noValidate
        onSubmit={(e) => void submit(e)}
        className="relative flex h-full w-full max-w-lg flex-col border-l border-line bg-surface"
      >
        <header className="flex items-center justify-between border-b border-line px-5 py-3">
          <h2 className="text-xl font-bold tracking-tight">{title}</h2>
          <Button aria-label="Close" onClick={onClose}>
            Close
          </Button>
        </header>

        <div className="flex flex-1 flex-col gap-5 overflow-y-auto px-5 py-4">
          <Field label="Product name" error={shown(errors.name)}>
            <input
              ref={nameRef}
              className={inputClass}
              value={name}
              aria-invalid={shown(errors.name) ? 'true' : undefined}
              onChange={(e) => setName(e.target.value)}
            />
          </Field>

          <Field label="Second-language name (optional)">
            <input className={inputClass} maxLength={NAME_EXTRA_MAX} value={nameAlt} onChange={(e) => setNameAlt(e.target.value)} />
          </Field>
          <Field label="Internal name (optional, staff only)">
            <input className={inputClass} maxLength={NAME_EXTRA_MAX} value={internalName} onChange={(e) => setInternalName(e.target.value)} />
          </Field>

          <Field label="Category" error={shown(errors.category)}>
            <select className={`${inputClass} min-h-12`} value={categoryId} onChange={(e) => setCategoryId(e.target.value)}>
              {activeCategories.length === 0 ? <option value="">No categories yet</option> : null}
              {activeCategories.map((c) => (
                <option key={c.id} value={c.id}>
                  {c.name}
                </option>
              ))}
            </select>
          </Field>

          <Field label="Description (optional)">
            <textarea className={inputClass} rows={2} maxLength={DESCRIPTION_MAX} value={description} onChange={(e) => setDescription(e.target.value)} />
          </Field>

          <div className="flex flex-col gap-1">
            <Field label="Ingredients (optional)">
              <textarea
                className={inputClass}
                rows={3}
                maxLength={INGREDIENTS_MAX}
                value={ingredients}
                onChange={(e) => setIngredients(e.target.value)}
              />
            </Field>
            <p className="flex justify-between text-xs text-ink-3">
              <span>Shown to cashiers on the till</span>
              <span data-testid="ingredients-count">
                {ingredients.length}/{INGREDIENTS_MAX}
              </span>
            </p>
          </div>

          <div className="flex flex-col gap-2">
            <Field label="Product image (optional)" error={photoError}>
              <input
                type="file"
                accept="image/png,image/jpeg,image/webp"
                className="text-sm font-normal"
                onChange={(e) => {
                  void pickPhoto(e.target.files?.[0]);
                  e.target.value = '';
                }}
              />
            </Field>
            <p className="text-xs text-ink-3">PNG, JPG or WEBP, up to 2 MB. Large images are shrunk to fit 950 x 600.</p>
            {preview ? (
              <div className="flex items-center gap-3">
                <img src={preview} alt="Product preview" className="h-24 w-36 rounded-lg border border-line object-cover" />
                <Button
                  onClick={() => {
                    setPending(null);
                    setPhotoUrl(null);
                  }}
                >
                  Remove image
                </Button>
              </div>
            ) : null}
          </div>

          <VariantFields
            single={single}
            rows={rows}
            archived={archived}
            errors={errors}
            shown={shown}
            onSingle={setSingle}
            onRow={patchRow}
            onAdd={addVariant}
            onRemove={removeVariant}
            onRestore={restoreVariant}
          />

          <AddonFields addons={addons} errors={errors} shown={shown} onChange={setAddons} />

          <section className="flex flex-col gap-2" aria-label="Quantity per bill">
            <h3 className="font-semibold">Quantity per bill (optional)</h3>
            <div className="grid grid-cols-2 gap-3">
              <Field label="Minimum per bill">
                <input className={inputClass} inputMode="numeric" value={minQty} onChange={(e) => setMinQty(e.target.value)} />
              </Field>
              <Field label="Maximum per bill" error={shown(errors.limits)}>
                <input className={inputClass} inputMode="numeric" value={maxQty} onChange={(e) => setMaxQty(e.target.value)} />
              </Field>
            </div>
            <p className="text-sm text-ink-2">The till will not complete a bill with fewer or more of this item (all its variants together).</p>
          </section>

          <div className="flex flex-col gap-1">
            <label className="flex min-h-12 items-center gap-3 text-base font-medium">
              <input type="checkbox" className="size-5" checked={sst} onChange={(e) => setSst(e.target.checked)} />
              SST applicable
            </label>
            <p className="text-sm text-ink-2">Follows the shop SST setting. Untick for items that never carry SST.</p>
          </div>
        </div>

        <footer className="flex items-center gap-3 border-t border-line px-5 py-3">
          <Button type="submit" variant="primary" disabled={busy}>
            Save item
          </Button>
          <Button onClick={onClose}>Cancel</Button>
          {saveError ? (
            <p role="alert" className={`text-sm ${errorBoxClass}`}>
              {saveError}
            </p>
          ) : submitted && hasErrors ? (
            <p role="alert" className={`text-sm ${errorBoxClass}`}>
              Fix the highlighted fields
            </p>
          ) : null}
        </footer>
      </form>
    </div>
  );
}

