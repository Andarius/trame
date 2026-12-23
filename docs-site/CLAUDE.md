# Docs-site notes

General docs rules: follow the global `writing-docs` skill. Repo-specific:

- Load-bearing flows get a designed walkthrough component (see `src/components/SyncFlow.astro`, `DataModelTree.astro`): theme-aware SVG via `--sl-*` variables, uniform node sizes, Starlight `<Tabs>` steppers, short tab labels so they don't wrap.
- Simple or throwaway diagrams stay Mermaid — rendered client-side, config in `astro.config.mjs`.
- The sidebar is the only navigation: `src/routeData.ts` opens the current page to its headings.
- `src/markdown/facts.mjs` makes every table row a target for the sidebar's filter, so start a row with what readers search for. A table headed `… | Cause | Fix` becomes error cards: put the exact message first. A table headed `Status` or `Phase` gets status dots, coloured by `TONES`.
- Product names at the start of a row, header, heading or bold list lead get their logo; add new ones to `src/markdown/icons.mjs`. The sidebar stays plain text.
- After changing `src/markdown/`, delete `node_modules/.astro`: Astro keeps the pages it already rendered.
- No walls of text: show a path, a choice or a chain of checks with `src/components/Flow.astro`, then keep a paragraph under 250 characters and a list under 6 items.
- Never hand-roll UI Starlight ships (tabs, cards, asides).
- "What shipped when" goes in `src/content/docs/releases/`.
- Release notes are also the desktop app's **What's new** popup (embedded at build time): put a UI feature's screenshot or GIF on its own line after its bullet, `![Alt](https://raw.githubusercontent.com/...)` as linked in its PR. Each image becomes a highlight captioned by that bullet's bold lead and first sentence; `## Other` and `## Upgrading` are left out of the popup.
- Node labels use real schema terms (`udb_rows`, `change_log`), not invented shorthand.
- A PR that touches the docs gets a preview under `pr-preview/pr-<N>/` and a comment with its link (`.github/workflows/docs.yml`). Build links from `import.meta.env.BASE_URL`, or they leave the preview.
