/** Parse "1-5, 6-10, 11" into [{start,end}] over a doc of `total` pages. */
export function parseRanges(
  text: string,
  total: number,
): { ok: true; ranges: { start: number; end: number }[] } | { ok: false; error: string } {
  const tokens = text.split(/[,\n]/).map((t) => t.trim()).filter(Boolean);
  if (tokens.length === 0) return { ok: false, error: "Enter at least one range, e.g. 1-5, 6-10." };
  const ranges: { start: number; end: number }[] = [];
  const seen = new Map<string, number>();
  for (const [index, tok] of tokens.entries()) {
    const m = tok.match(/^(\d+)\s*-\s*(\d+)$/) || tok.match(/^(\d+)$/);
    if (!m) return { ok: false, error: `“${tok}” is not a valid range (use 1-5 or 7).` };
    const start = Number(m[1]);
    const end = Number(m[2] ?? m[1]);
    if (start < 1 || end < 1 || start > end) return { ok: false, error: `“${tok}” is not a valid range.` };
    if (end > total) return { ok: false, error: `“${tok}” is beyond the ${total}-page document.` };
    const key = `${start}-${end}`;
    const first = seen.get(key);
    if (first !== undefined) {
      return { ok: false, error: `Remove entry ${index + 1} (“${tok}”). It repeats entry ${first}.` };
    }
    seen.set(key, index + 1);
    ranges.push({ start, end });
  }
  return { ok: true, ranges };
}
