// Size of the seeded workspace: a heavy but plausible long-time user.
export const SESSIONS = 1000;
export const PROJECTS = 10;
export const STORIES = 50;
export const PAGES = 300;
export const ROWS = 2000;

export const pad = (n: number, width = 4) => String(n).padStart(width, "0");
export const sessionTitle = (i: number) => `perf session ${pad(i)}`;
// a permutation of 0..ROWS-1, so insertion order differs from title order
export const rowTitle = (i: number) => `item ${pad((i * 7919 + 1234) % ROWS)}`;

export const BIG_PAGE = {
  title: "perf big page",
  blocks: 2000,
  text: (i: number) => `paragraph ${i} of the big page, long enough to wrap like real prose does in a note`,
};

export const DB = { name: "perf db", views: { all: "All rows", desc: "Newest first" } };

// live shells in the Agents view; ~1.3 MB of ANSI output each overflows the backend's 1 MiB
// replay ring, as a long-running agent does; `working` of them keep redrawing a status line
export const AGENTS = { count: 30, lines: 12000, working: 8 };
// a working agent's spinner: one status line redrawn every 100 ms
export const WORKING = `i=0; while :; do i=$((i+1)); printf '\\r\\033[2K\\033[38;5;214m* working\\033[0m (%d)' $i; sleep 0.1; done`;
export const agentLine = (n: number) => `agent output line ${n}: reading files, editing code, running the tests`;

// a week of Claude and Codex transcripts, each past the scanner's 512 KiB head + 256 KiB tail
export const TRANSCRIPTS = { claude: 185, codex: 432, projects: 20, bytes: 800_000 };
