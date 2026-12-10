// Find and replace for the native code editor, after CodeMirror's @codemirror/search defaults.

export type SearchQuery = { search: string; replace: string; caseSensitive: boolean; regexp: boolean; wholeWord: boolean };
export type Match = { from: number; to: number };

export const EMPTY_QUERY: SearchQuery = { search: "", replace: "", caseSensitive: false, regexp: false, wholeWord: false };

const escape = (text: string) => text.replace(/[.*+?^${}()|[\]\\\/-]/g, "\\$&");
const isWord = (c: string | undefined) => !!c && /\w/.test(c);

/** The pattern a query matches, or null for an empty search or an invalid regexp. */
export function compile(q: SearchQuery): RegExp | null {
  if (!q.search) return null;
  let source = q.regexp ? q.search : escape(q.search);
  if (q.wholeWord) {
    const first = q.regexp ? "a" : q.search[0];
    const last = q.regexp ? "a" : q.search[q.search.length - 1];
    source = `${isWord(first) ? "(?<!\\w)" : ""}(?:${source})${isWord(last) ? "(?!\\w)" : ""}`;
  }
  try {
    return new RegExp(source, `gm${q.caseSensitive ? "" : "i"}`);
  } catch {
    return null;
  }
}

/** Every non-empty match in document order, up to `limit`. */
export function findMatches(value: string, q: SearchQuery, limit = 5000): Match[] {
  const re = compile(q);
  if (!re) return [];
  const out: Match[] = [];
  for (let m = re.exec(value); m && out.length < limit; m = re.exec(value)) {
    if (m[0] === "") re.lastIndex++;
    else out.push({ from: m.index, to: m.index + m[0].length });
  }
  return out;
}

/** The index of the first match starting at or after `pos` (going down) or ending at or before it (going up), wrapping around. */
export function stepMatch(matches: readonly Match[], pos: number, dir: 1 | -1): number {
  if (!matches.length) return -1;
  if (dir > 0) {
    const i = matches.findIndex((m) => m.from >= pos);
    return i < 0 ? 0 : i;
  }
  for (let i = matches.length - 1; i >= 0; i--) if (matches[i].to <= pos) return i;
  return matches.length - 1;
}

/** What a match is replaced with: in regexp mode `$&`, `$1`.. and `\n`, `\t`, `\\` are expanded. */
export function replacement(value: string, q: SearchQuery, match: Match): string {
  if (!q.regexp) return q.replace;
  const re = compile(q);
  if (!re) return q.replace;
  re.lastIndex = match.from;
  const m = re.exec(value);
  if (!m) return q.replace;
  return q.replace.replace(/\$([&$]|\d{1,2})|\\([nt\\])/g, (_, group: string | undefined, escaped: string | undefined) => {
    if (escaped) return escaped === "n" ? "\n" : escaped === "t" ? "\t" : "\\";
    if (group === "&") return m[0];
    if (group === "$") return "$";
    return m[Number(group)] ?? "";
  });
}

/** The text after replacing one match, and where the caret lands. */
export function replaceOne(value: string, q: SearchQuery, match: Match): { value: string; at: number } {
  const text = replacement(value, q, match);
  return { value: value.slice(0, match.from) + text + value.slice(match.to), at: match.from + text.length };
}

/** The text with every match replaced, and how many were. */
export function replaceAll(value: string, q: SearchQuery): { value: string; count: number } {
  const matches = findMatches(value, q, Infinity);
  let out = "";
  let at = 0;
  for (const m of matches) {
    out += value.slice(at, m.from) + replacement(value, q, m);
    at = m.to;
  }
  return { value: out + value.slice(at), count: matches.length };
}
