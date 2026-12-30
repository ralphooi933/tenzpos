import { useState, type FormEvent } from 'react';
import type { Category } from '../../../counter/db/schema';
import { saveCategory } from '../../services/catalog';
import { useBoDeps } from '../BoDepsContext';
import { Button } from '../../../ui';
import { Field, inputClass } from '../components/Field';
import { hiddenTag } from './hiddenTag';

/** Add, rename and archive categories. Stays mounted while closed, so a half-typed name is not lost. */
export function CategoriesPanel({ open, categories, run }: {
  open: boolean;
  categories: Category[];
  run: (change: () => Promise<unknown>) => Promise<boolean>;
}) {
  const deps = useBoDeps();
  const [newCategory, setNewCategory] = useState('');
  const [editCategory, setEditCategory] = useState<{ id: string; name: string; was: Category } | null>(null);
  if (!open) return null;

  const nextSort = (xs: Array<{ sortOrder: number }>): number => xs.reduce((m, x) => Math.max(m, x.sortOrder), 0) + 1;

  async function addCategory(e: FormEvent) {
    e.preventDefault();
    const ok = await run(() => saveCategory(deps, { name: newCategory, sortOrder: nextSort(categories), active: true }));
    if (ok) setNewCategory('');
  }

  function renderCategory(c: Category) {
    return (
      <li key={c.id} className={`flex flex-wrap items-center gap-2 py-1 ${c.active ? '' : 'opacity-60'}`}>
        {editCategory?.id === c.id ? (
          <form
            className="flex items-end gap-2"
            onSubmit={(e) => {
              e.preventDefault();
              void run(() => saveCategory(deps, { ...c, name: editCategory.name, was: editCategory.was })).then((ok) => ok && setEditCategory(null));
            }}
          >
            <Field label="Rename category">
              <input
                className={inputClass}
                value={editCategory.name}
                onChange={(e) => setEditCategory({ ...editCategory, name: e.target.value })}
              />
            </Field>
            <Button type="submit">
              Save category
            </Button>
            <Button className="text-sm" onClick={() => setEditCategory(null)}>
              Cancel
            </Button>
          </form>
        ) : (
          <>
            <span>{c.name}</span>
            {!c.active ? hiddenTag : null}
            <Button
              className="text-sm"
              aria-label={`Rename category ${c.name}`}
              onClick={() => setEditCategory({ id: c.id, name: c.name, was: c })}
            >
              Rename
            </Button>
            <Button
              className="text-sm"
              aria-label={`${c.active ? 'Archive' : 'Restore'} category ${c.name}`}
              onClick={() => void run(() => saveCategory(deps, { ...c, active: !c.active, was: c }))}
            >
              {c.active ? 'Archive' : 'Restore'}
            </Button>
          </>
        )}
      </li>
    );
  }

  return (
    <div className="rounded-2xl border border-line bg-surface p-4">
      <h2 className="text-xs font-bold uppercase tracking-wide text-ink-3">Categories</h2>
      <ul className="mt-1 divide-y divide-line-soft">{categories.map(renderCategory)}</ul>
      <form onSubmit={(e) => void addCategory(e)} className="mt-2 flex items-end gap-2">
        <Field label="Category name">
          <input className={inputClass} value={newCategory} onChange={(e) => setNewCategory(e.target.value)} />
        </Field>
        <Button type="submit">
          Add category
        </Button>
      </form>
    </div>
  );
}
