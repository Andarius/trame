// Grouping keys for perf records: stable across runs and UI rewrites, free of ids.
// URL params that name a location; filters and toggles don't
const LOCATION = ["page", "db", "client", "plugin", "card", "term", "section", "session"];
const ID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|\b[0-9a-f]{24,}\b/gi;

/** A location without its ids, e.g. `terminals term=all` or `page page=:id`. */
export function routeKey(href: string): string {
  const p = new URL(href, "http://x").searchParams;
  const parts = [p.get("view") ?? "board"];
  for (const k of LOCATION) {
    const v = p.get(k);
    if (v !== null) parts.push(`${k}=${v.replace(ID, ":id")}`);
  }
  return parts.join(" ");
}

export const apiPath = (url: string) => new URL(url, "http://x").pathname.replace(ID, ":id");
