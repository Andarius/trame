// Copyright (c) 2026 Julien Brayere
// SPDX-License-Identifier: MIT

// Language aliases and keywords are adapted from Trame app/web/src/md/md-highlight.tsx.
type Language = "python" | "ts" | "bash" | "json" | "sql";
type TokenKind = "plain" | "comment" | "string" | "number" | "keyword";
export type CodeToken = { kind: TokenKind; text: string };

const ALIASES: Record<string, Language> = {
  python: "python", py: "python",
  ts: "ts", tsx: "ts", typescript: "ts", js: "ts", jsx: "ts", javascript: "ts",
  bash: "bash", sh: "bash", shell: "bash", zsh: "bash", console: "bash",
  json: "json", sql: "sql",
};

const KEYWORDS: Record<Language, Set<string>> = {
  python: new Set(
    "def return import from as class if elif else for while in not and or is None True False try except finally raise with yield lambda pass break continue global nonlocal assert del async await match case self".split(" "),
  ),
  ts: new Set(
    "const let var function return if else for while do switch case break continue class extends implements interface type enum import export from as default new typeof instanceof in of void null undefined true false this super async await yield try catch finally throw public private protected readonly static get set namespace declare keyof satisfies abstract =>".split(" "),
  ),
  bash: new Set(
    "if then else elif fi for in do done while until case esac function return local export set echo cd source exit break continue".split(" "),
  ),
  json: new Set(["true", "false", "null"]),
  sql: new Set(
    "select from where insert into update delete set values create table drop alter add column primary key foreign references default null not and or as join left right inner outer full on group by order having limit offset distinct union all count sum avg min max case when then else end is like between exists asc desc index unique constraint returning".split(" "),
  ),
};

const SINGLE_QUOTED = /'(?:[^'\\\n]|\\.)*'/;
const DOUBLE_QUOTED = /"(?:[^"\\\n]|\\.)*"/;
const QUOTED = `${SINGLE_QUOTED.source}|${DOUBLE_QUOTED.source}`;
const NUMBER = /0[xX][\da-fA-F_]+|0[bB][01_]+|0[oO][0-7_]+|\d[\d_]*(?:\.\d+)?(?:[eE][+-]?\d+)?/;
const WORD = /[A-Za-z_$][\w$]*/;
const C_BLOCK_COMMENT = /\/\*[\s\S]*?\*\//;

function pattern(comments: string, strings: string, words = WORD.source): RegExp {
  return new RegExp(`(${comments})|(${strings})|(${NUMBER.source})|(${words})`, "g");
}

const PATTERNS: Record<Language, RegExp> = {
  python: pattern(/#[^\n]*/.source, `${/"""[\s\S]*?"""|'''[\s\S]*?'''/.source}|${QUOTED}`),
  ts: pattern(`${C_BLOCK_COMMENT.source}|${/\/\/[^\n]*/.source}`, `${QUOTED}|${/`(?:[^`\\]|\\[\s\S])*`/.source}`, `${WORD.source}|=>`),
  bash: pattern(/#[^\n]*/.source, QUOTED),
  json: pattern(/(?!)/.source, DOUBLE_QUOTED.source),
  sql: pattern(`${C_BLOCK_COMMENT.source}|${/--[^\n]*/.source}`, /'(?:[^']|'')*'|"(?:[^"]|"")*"/.source),
};

export function tokenizeCode(source: string, label: string): CodeToken[] {
  const name = label.toLowerCase();
  if (!Object.prototype.hasOwnProperty.call(ALIASES, name)) {
    return source ? [{ kind: "plain", text: source }] : [];
  }
  const language = ALIASES[name];
  const tokens: CodeToken[] = [];
  function push(kind: TokenKind, text: string) {
    if (!text) return;
    const last = tokens[tokens.length - 1];
    if (last?.kind === kind) last.text += text;
    else tokens.push({ kind, text });
  }

  let offset = 0;
  for (const match of source.matchAll(PATTERNS[language])) {
    const [text, comment, string, number, word] = match;
    push("plain", source.slice(offset, match.index));
    const keyword = word && KEYWORDS[language].has(language === "sql" ? word.toLowerCase() : word);
    push(comment ? "comment" : string ? "string" : number ? "number" : keyword ? "keyword" : "plain", text);
    offset = match.index + text.length;
  }
  push("plain", source.slice(offset));
  return tokens;
}
