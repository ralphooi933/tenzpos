/** The variant the Recipes screen should open on, set by a link elsewhere (the catalog) just before it changes the route. */
let target: string | null = null;

export function setRecipeTarget(variantId: string | null): void {
  target = variantId;
}

/** Reads and clears the pending target. */
export function takeRecipeTarget(): string | null {
  const t = target;
  target = null;
  return t;
}
