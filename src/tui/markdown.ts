/** Tiny inline-Markdown parser for LLM prose (bold, italic, code, strike). */

export interface MdSegment {
  text: string;
  bold: boolean;
  italic: boolean;
  code: boolean;
  strike: boolean;
}

function plain(text: string): MdSegment {
  return { text, bold: false, italic: false, code: false, strike: false };
}

function styled(text: string, style: "bold" | "italic" | "code" | "strike"): MdSegment[] {
  if (style === "code") {
    return [{ text, bold: false, italic: false, code: true, strike: false }];
  }
  // Recurse so **bold *both* styles** nests correctly.
  return parseInlineMarkdown(text).map((s) => ({ ...s, [style]: true }));
}

/** Split one line into styled segments. Unclosed markers stay literal. */
export function parseInlineMarkdown(input: string): MdSegment[] {
  const out: MdSegment[] = [];
  let literal = "";
  const flush = (): void => {
    if (literal !== "") {
      out.push(plain(literal));
      literal = "";
    }
  };
  let i = 0;
  while (i < input.length) {
    const rest = input.slice(i);
    let matched = false;
    // Bold **...**
    if (rest.startsWith("**")) {
      const end = input.indexOf("**", i + 2);
      if (end !== -1) {
        flush();
        out.push(...styled(input.slice(i + 2, end), "bold"));
        i = end + 2;
        matched = true;
      }
    } else if (rest.startsWith("~~")) {
      const end = input.indexOf("~~", i + 2);
      if (end !== -1) {
        flush();
        out.push(...styled(input.slice(i + 2, end), "strike"));
        i = end + 2;
        matched = true;
      }
    } else if (rest.startsWith("`")) {
      // Code span: match the same backtick run length.
      const run = /^`+/.exec(rest)?.[0] ?? "`";
      const end = input.indexOf(run, i + run.length);
      if (end !== -1) {
        flush();
        out.push(...styled(input.slice(i + run.length, end), "code"));
        i = end + run.length;
        matched = true;
      }
    } else if (rest.startsWith("*")) {
      const end = input.indexOf("*", i + 1);
      if (end !== -1) {
        flush();
        out.push(...styled(input.slice(i + 1, end), "italic"));
        i = end + 1;
        matched = true;
      }
    }
    if (!matched) {
      literal += input[i];
      i += 1;
    }
  }
  flush();
  // Merge adjacent segments with identical styling.
  const merged: MdSegment[] = [];
  for (const seg of out) {
    const prev = merged[merged.length - 1];
    if (
      prev &&
      prev.bold === seg.bold &&
      prev.italic === seg.italic &&
      prev.code === seg.code &&
      prev.strike === seg.strike
    ) {
      prev.text += seg.text;
    } else {
      merged.push({ ...seg });
    }
  }
  return merged;
}

export interface PathPart {
  text: string;
  isPath: boolean;
}

const ABS_PATH_RE = /(?<![A-Za-z0-9_/.~\-])\/(?:[\w.~\-]+(?:\/[\w.~\-]+)*\/?)/g;

/** Split absolute /paths/ out of prose so the UI can color them. URLs and
 *  fractions (12/34) never match; trailing sentence dots stay outside. */
export function splitPaths(input: string): PathPart[] {
  const parts: PathPart[] = [];
  let last = 0;
  for (const m of input.matchAll(ABS_PATH_RE)) {
    const start = m.index ?? 0;
    const raw = m[0];
    const path = raw.replace(/(?<![/.])\.+$/, "");
    const trail = raw.slice(path.length);
    if (start > last) parts.push({ text: input.slice(last, start), isPath: false });
    parts.push({ text: path, isPath: true });
    if (trail !== "") parts.push({ text: trail, isPath: false });
    last = start + raw.length;
  }
  if (last < input.length) parts.push({ text: input.slice(last), isPath: false });
  if (parts.length === 0) parts.push({ text: input, isPath: false });
  return parts;
}

export interface MdTable {
  header: string[];
  rows: string[][];
}

function splitRow(line: string): string[] {
  return line
    .trim()
    .replace(/^\||\|$/g, "")
    .split("|")
    .map((c) => c.trim());
}

function isDelimiterRow(cells: string[]): boolean {
  return cells.length > 0 && cells.every((c) => /^:?-{1,}:?$/.test(c));
}

/**
 * Parse a GitHub-style table starting at lines[0]. Returns the table plus
 * how many input lines it consumed, or null when not a table.
 */
export function parseTableBlock(lines: string[]): { table: MdTable; consumed: number } | null {
  if (lines.length < 2) return null;
  if (!lines[0].trim().startsWith("|")) return null;
  const header = splitRow(lines[0]);
  if (!isDelimiterRow(splitRow(lines[1]))) return null;
  const rows: string[][] = [];
  let consumed = 2;
  for (let i = 2; i < lines.length; i++) {
    if (!lines[i].trim().startsWith("|")) break;
    rows.push(splitRow(lines[i]));
    consumed += 1;
  }
  return { table: { header, rows }, consumed };
}

/** Column widths for aligned rendering (capped so one cell cannot explode). */
export function tableWidths(table: MdTable, maxCell = 42): number[] {
  const cols = Math.max(table.header.length, ...table.rows.map((r) => r.length));
  const widths = new Array<number>(cols).fill(0);
  const consider = (row: string[]): void => {
    row.forEach((cell, i) => {
      widths[i] = Math.max(widths[i], Math.min(cell.length, maxCell));
    });
  };
  consider(table.header);
  table.rows.forEach(consider);
  return widths;
}

export function truncateCell(cell: string, maxCell = 42): string {
  return cell.length > maxCell ? `${cell.slice(0, maxCell - 1)}…` : cell;
}
