import { useRef } from 'react';
import { Button, Chip, Icon, errorBoxClass } from '../../../../ui';
import { useLongPress } from '../../useLongPress';
import { useCategoryReorder } from './useCategoryReorder';

export const ALL = 'all';
/** Hold a category chip this long to start moving it. */
const REORDER_HOLD_MS = 400;

function CategoryChip({
  category,
  selected,
  reordering,
  dragging,
  onSelect,
  onHold,
  onGrab,
}: {
  category: { id: string; name: string };
  selected: boolean;
  reordering: boolean;
  dragging: boolean;
  onSelect: () => void;
  onHold: () => void;
  onGrab: () => void;
}) {
  const hold = useLongPress(onHold, { ms: REORDER_HOLD_MS });
  const lift = reordering ? (dragging ? 'z-10 -translate-y-1 scale-105 shadow-lg ring-2 ring-live' : '-translate-y-0.5 shadow-md') : '';
  return (
    <Chip
      data-chip-id={category.id}
      selected={selected}
      onClick={reordering ? undefined : onSelect}
      onPointerDownCapture={reordering ? onGrab : undefined}
      {...(reordering ? {} : hold)}
      className={`shrink-0 px-4 text-sm font-semibold transition-[transform,box-shadow] ${reordering ? 'touch-none select-none' : ''} ${lift}`}
    >
      {category.name}
    </Chip>
  );
}

/** Menu search and the category chips above the item buttons. */
export function CategoryBar({
  categories,
  highlighted,
  onCategory,
  search,
  onSearch,
}: {
  categories: { id: string; name: string }[];
  /** The chip shown as chosen; null while a search has results of its own. */
  highlighted: string | null;
  onCategory: (id: string) => void;
  /** null = the search box is closed. */
  search: string | null;
  onSearch: (text: string | null) => void;
}) {
  const barRef = useRef<HTMLDivElement>(null);
  const { chips, reordering, dragId, grab, start, done, error } = useCategoryReorder(categories, barRef);

  return (
    <>
    <div ref={barRef} className="flex items-center gap-2 px-6 pb-3.5 pt-1 max-sm:px-3 max-sm:pb-2">
      {search === null ? (
        <button
          type="button"
          aria-label="Search menu"
          title="Search"
          onClick={() => onSearch('')}
          className="flex min-h-12 min-w-12 shrink-0 items-center justify-center rounded-xl border border-line text-ink-2 hover:bg-surface"
        >
          <Icon name="search" className="h-5 w-5" />
        </button>
      ) : (
        <div className="flex min-h-12 w-64 shrink-0 items-center rounded-xl border border-live bg-surface pl-3">
          <Icon name="search" className="h-5 w-5 shrink-0 text-ink-3" />
          <input
            type="text"
            autoFocus
            aria-label="Search menu"
            placeholder="Search"
            value={search}
            onChange={(e) => onSearch(e.target.value)}
            className="min-w-0 flex-1 bg-transparent px-2 text-base text-ink outline-none placeholder:text-ink-3"
          />
          <button
            type="button"
            aria-label="Clear search"
            onClick={() => onSearch(null)}
            className="flex min-h-12 min-w-12 shrink-0 items-center justify-center rounded-xl text-ink-3 hover:bg-raised"
          >
            <Icon name="x" className="h-5 w-5" />
          </button>
        </div>
      )}
      <div role="group" aria-label="Categories" className="flex min-w-0 flex-1 gap-1.5 overflow-x-auto py-1 [mask-image:linear-gradient(90deg,#000_90%,transparent)] [scrollbar-width:none] [&::-webkit-scrollbar]:hidden">
        <Chip selected={highlighted === ALL} onClick={() => onCategory(ALL)} className="shrink-0 px-4 text-sm font-semibold">
          All
        </Chip>
        {chips.map((c) => (
          <CategoryChip
            key={c.id}
            category={c}
            selected={highlighted === c.id}
            reordering={reordering}
            dragging={dragId === c.id}
            onSelect={() => onCategory(c.id)}
            onHold={() => start(c.id)}
            onGrab={() => grab(c.id)}
          />
        ))}
      </div>
      {reordering && (
        <Button variant="primary" onClick={() => void done()} className="min-h-12 shrink-0 font-bold">
          Done
        </Button>
      )}
    </div>
    {error && (
      <p role="alert" className={`mx-6 mb-3 text-base font-medium ${errorBoxClass}`}>
        {error}
      </p>
    )}
    </>
  );
}
