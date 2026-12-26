import { useMemo } from "react";
import { CopyButton } from "../ui/CopyButton";
import { tokenizeCode, type CodeToken } from "./code-tokens";

// The web reader's token colors, the same in both themes.
const TOKEN_CLASS: Record<CodeToken["kind"], string> = {
  plain: "text-ink-soft",
  keyword: "text-copper",
  string: "text-active",
  number: "text-paused",
  comment: "text-ink-muted",
};

function codeLines(source: string, language: string) {
  const lines: CodeToken[][] = [[]];
  let column = 0;
  for (const token of tokenizeCode(source.replace(/\r\n?/g, "\n"), language)) {
    const parts = token.text.split("\n");
    parts.forEach((part, index) => {
      if (index > 0) {
        lines.push([]);
        column = 0;
      }
      const text = part.split("\t").map((fragment, i) => {
        const padding = i ? 4 - column % 4 : 0;
        column += padding + fragment.length;
        return " ".repeat(padding) + fragment;
      }).join("");
      if (text) lines[lines.length - 1].push({ ...token, text });
    });
  }
  return lines;
}

export function CodeSource({ source, language = "", className = "px-3 py-2 text-xs leading-5" }: {
  source: string; language?: string; className?: string;
}) {
  const lines = useMemo(() => codeLines(source, language), [source, language]);
  return (
    <div className="flex w-full min-w-0 flex-row overflow-x-auto">
      <div className={`flex flex-none flex-col font-mono whitespace-pre ${className}`}>
        {lines.map((line, i) => (
          <div key={i} className="flex flex-row">
            {line.length ? line.map(({ kind, text }, j) => (
              <span key={j} className={`flex-none ${TOKEN_CLASS[kind]}`}>{text}</span>
            )) : <span> </span>}
          </div>
        ))}
      </div>
    </div>
  );
}

// The web reader's snippet card: the language tag sits in the top-right corner.
export function CodeBlock({ language, source, size = 13 }: { language: string; source: string; size?: number }) {
  return (
    <div className="group/code relative flex min-w-0 flex-col rounded-md bg-panel">
      {language && <span className="pointer-events-none absolute right-1.5 top-1 select-none text-[9px] uppercase tracking-wide text-ink-muted/50 group-hover/code:opacity-0">
        {language}
      </span>}
      <CopyButton text={source} compact className="absolute right-1 top-1 z-10 bg-panel opacity-0 group-hover/code:opacity-100" />
      <CodeSource source={source} language={language}
        className={`p-2 text-[${Math.round(size * 92) / 100}px] leading-relaxed`} />
    </div>
  );
}
