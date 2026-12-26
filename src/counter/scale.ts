/*
 * The scale hook. A shop with a connected scale (serial, USB or Bluetooth) plugs in a reader here; the counter then shows a
 * "Read scale" button on the weight screen. This is the interface only: no scale is wired in yet, so getScale() returns null
 * and the weight is typed.
 */
export interface ScaleReader {
  /** The weight now on the scale in whole grams, once it is steady. Rejects when the scale is off or the weight is unstable. */
  readGrams(): Promise<number>;
}

let scale: ScaleReader | null = null;

/** The connected scale, or null when there is none. */
export const getScale = (): ScaleReader | null => scale;

/** Installs (or with null removes) the scale reader. Called by whatever driver talks to the hardware. */
export function setScale(reader: ScaleReader | null): void {
  scale = reader;
}
