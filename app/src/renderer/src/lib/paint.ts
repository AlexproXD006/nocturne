// What is painted every frame goes through here: the screen may draw 240 of them a second and, without this,
// each one would lay out and paint again for a change nobody can see.

/** Writing the same text again still replaces the node and lays it out. */
export function setText(el: Element, text: string): void {
  if (el.textContent !== text) el.textContent = text
}

/** `at` (0..1) of a bar `width` px long, in steps of half a pixel: the least that shows. The same style written twice costs nothing. */
export function toHalfPixel(at: number, width: number): number {
  return width > 0 ? Math.round(at * width * 2) / (width * 2) : at
}
