import { expect, test } from "bun:test";
import { apiPath, routeKey } from "./keys.ts";

// these keys group records across runs and UI rewrites: ids and filters must never split them
test("route keys keep the location, drop ids and filters", () => {
  const id = "0f8b6d2e-1c3a-4b5d-9e7f-123456789abc";
  for (
    const [href, expected] of [
      ["/", "board"],
      ["/?view=list&q=open&group=project", "list"],
      [`/?view=page&page=${id}`, "page page=:id"],
      [`/?view=terminals&term=all`, "terminals term=all"],
      [`/?view=terminals&term=term:${id}`, "terminals term=term::id"],
      [`/?session=${id}&full=0`, "board session=:id"],
    ] as const
  ) {
    expect(routeKey(href), href).toBe(expected);
  }
});

test("API paths drop ids and query strings", () => {
  expect(apiPath("http://127.0.0.1:8790/api/pages/0f8b6d2e-1c3a-4b5d-9e7f-123456789abc?x=1")).toBe("/api/pages/:id");
  expect(apiPath("/api/import/claude?days=7")).toBe("/api/import/claude");
});
