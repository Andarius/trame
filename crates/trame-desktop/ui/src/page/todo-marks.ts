// From Trame core/todo-marks.ts.
export type Marks = Record<string, string>;

// Keep the most recent edit dates on the todo.
export const UPDATED_CAP = 5;

const MARK = "\\{\\{trame:([a-z_][a-z0-9_]*)=([^{}\\n]*)\\}\\}";
const READ_RE = new RegExp(MARK, "g");
const STRIP_RE = new RegExp(`[ \\t]*${MARK}`, "g");

export function readMarks(text: string): Marks {
  const out: Marks = {};
  for (const [, key, value] of text.matchAll(READ_RE)) {
    out[key] ??= value.trim();
  }
  return out;
}

// the line without its marks — what merges and quote lookups compare on
export function stripMarks(text: string): string {
  return text.replace(STRIP_RE, "");
}

export function setMark(text: string, key: string, value: string): string {
  if (key in readMarks(text)) return text;
  return `${text}${/\s$|^$/.test(text) ? "" : " "}{{trame:${key}=${value}}}`;
}

export function readList(text: string, key: string): string[] {
  const raw = readMarks(text)[key];
  return raw ? raw.split(",").map((v) => v.trim()).filter(Boolean) : [];
}

// unlike setMark, replaces a mark that is already there (append-only lists)
export function writeMark(text: string, key: string, value: string): string {
  const stripped = removeMark(text, key);
  return value ? setMark(stripped, key, value) : stripped;
}

const mergeDays = (...lists: string[][]): string =>
  [...new Set(lists.flat())].sort().slice(-UPDATED_CAP).join(",");

// Changes on the creation date already have a stamp.
export function touchTodo(text: string, day: string): string {
  if (readMarks(text).created_at === day) return text;
  return writeMark(
    text,
    "updated_at",
    mergeDays(readList(text, "updated_at"), [day]),
  );
}

export function removeMark(text: string, key: string): string {
  return text.replace(
    new RegExp(`[ \\t]*\\{\\{trame:${key}=[^{}\\n]*\\}\\}`, "g"),
    "",
  );
}

export const todayMark = (d: Date = new Date()): string =>
  [
    d.getFullYear(),
    String(d.getMonth() + 1).padStart(2, "0"),
    String(d.getDate()).padStart(2, "0"),
  ].join("-");
