/** Tiny 3-row digital digits for the waiting indicator (no dependency). */
const GLYPHS: Record<string, string[]> = {
  "0": [" _ ", "| |", "|_|"],
  "1": ["   ", "  |", "  |"],
  "2": [" _ ", " _|", "|_ "],
  "3": [" _ ", " _|", " _|"],
  "4": ["   ", "|_|", "  |"],
  "5": [" _ ", "|_ ", " _|"],
  "6": [" _ ", "|_ ", "|_|"],
  "7": [" _ ", "  |", "  |"],
  "8": [" _ ", "|_|", "|_|"],
  "9": [" _ ", "|_|", " _|"],
};

/** Render digits as exactly 3 rows; unknown chars become blanks. */
export function bigDigits(text: string): [string, string, string] {
  const rows = ["", "", ""];
  for (const ch of text) {
    const g = GLYPHS[ch] ?? ["   ", "   ", "   "];
    rows[0] += g[0] + " ";
    rows[1] += g[1] + " ";
    rows[2] += g[2] + " ";
  }
  return [rows[0].trimEnd(), rows[1].trimEnd(), rows[2].trimEnd()];
}
