/**
 * Truncate display text at a clean boundary (paragraph, sentence, word)
 * instead of slicing mid-word. Short text passes through untouched.
 */
export function truncateText(text: string, max: number): string {
  const clean = text.trim();
  if (clean.length <= max) return clean;
  const window = clean.slice(0, max);
  const boundaries: Array<[number, boolean]> = [
    // [index, keepOneChar] — sentence cuts keep their period.
    [window.lastIndexOf("\n\n"), false],
    [window.lastIndexOf(". "), true],
    [window.lastIndexOf(".\n"), true],
    [window.lastIndexOf("\n"), false],
    [window.lastIndexOf(" "), false],
  ];
  for (const [at, keep] of boundaries) {
    if (at > max * 0.5) return `${window.slice(0, keep ? at + 1 : at).trimEnd()}…`;
  }
  return `${window.trimEnd()}…`;
}
