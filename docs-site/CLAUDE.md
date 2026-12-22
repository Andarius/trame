# Docs-site notes

General docs rules: follow the global `writing-docs` skill. Repo-specific:

- Load-bearing flows get a designed walkthrough component (see `src/components/SyncFlow.astro`, `DataModelTree.astro`): theme-aware SVG via `--sl-*` variables, uniform node sizes, Starlight `<Tabs>` steppers, short tab labels so they don't wrap.
- Simple or throwaway diagrams stay Mermaid — rendered client-side, config in `astro.config.mjs`.
- Never hand-roll UI Starlight ships (tabs, cards, asides).
- "What shipped when" goes in `src/content/docs/releases/`.
- Release notes are also the desktop app's **What's new** popup (embedded at build time): put a UI feature's screenshot or GIF on its own line after its bullet, `![Alt](https://raw.githubusercontent.com/...)` as linked in its PR. Each image becomes a highlight captioned by that bullet's bold lead and first sentence; `## Other` and `## Upgrading` are left out of the popup.
- Node labels use real schema terms (`udb_rows`, `change_log`), not invented shorthand.
- A PR that touches the docs gets a preview under `pr-preview/pr-<N>/` and a comment with its link (`.github/workflows/docs.yml`). Build links from `import.meta.env.BASE_URL`, or they leave the preview.
