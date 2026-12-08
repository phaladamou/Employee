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
