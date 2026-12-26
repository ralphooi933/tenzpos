/* Small drawings for the "Does this look right?" answers. Decorative: each answer also says it in words. */

const svg = { viewBox: '0 0 96 64', className: 'h-16 w-24', 'aria-hidden': true, fill: 'none', stroke: 'currentColor', strokeWidth: 2 } as const;

/** 58 mm: the long ruler spills onto a second line. */
export const Paper58 = () => (
  <svg {...svg}>
    <path d="M28 4h40v56H28z" />
    <path d="M32 18h32M32 34h32M32 44h16" strokeWidth={4} />
  </svg>
);
/** 80 mm: both rulers fit on one line each. */
export const Paper80 = () => (
  <svg {...svg}>
    <path d="M14 4h68v56H14z" />
    <path d="M20 22h38M20 40h56" strokeWidth={4} />
  </svg>
);
export const CutFull = () => (
  <svg {...svg}>
    <path d="M28 4h40v34H28zM28 50h40v12H28z" />
  </svg>
);
export const CutPartial = () => (
  <svg {...svg}>
    <path d="M28 4h40v40H52v8H44v-8H28zM28 52h40v10H28z" />
  </svg>
);
export const CutNone = () => (
  <svg {...svg}>
    <path d="M28 4h40v46l-5 6-5-6-5 6-5-6-5 6-5-6-5 6-5-6z" />
  </svg>
);
export const DrawerOpen = () => (
  <svg {...svg}>
    <path d="M14 14h68v22H14zM8 36h80v20H8zM40 46h16" />
  </svg>
);
export const DrawerNone = () => (
  <svg {...svg}>
    <path d="M14 20h68v30H14zM40 35h16M30 8l36 52" />
  </svg>
);
