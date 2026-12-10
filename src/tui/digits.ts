/** Tiny 3-row block text for the waiting indicator (no dependency). */
const GLYPHS: Record<string, string[]> = {
  t: ["███", " █ ", " █ "],
  h: ["█ █", "███", "█ █"],
  i: ["███", " █ ", "███"],
  n: ["██ ", "█ █", "█ █"],
  k: ["█ █", "██ ", "█ █"],
  g: [" ██", "█  ", "███"],
};

/** Render text as exactly 3 rows; unknown chars become blanks. */
export function bigText(text: string): [string, string, string] {
  const rows = ["", "", ""];
  for (const ch of text.toLowerCase()) {
    const g = GLYPHS[ch] ?? ["   ", "   ", "   "];
    rows[0] += g[0] + " ";
    rows[1] += g[1] + " ";
    rows[2] += g[2] + " ";
  }
  return [rows[0].trimEnd(), rows[1].trimEnd(), rows[2].trimEnd()];
}
