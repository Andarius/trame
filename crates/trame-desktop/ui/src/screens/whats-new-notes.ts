export type NotePart = { kind: "text"; text: string } | { kind: "image"; src: string; alt: string };

// a line that is only `![alt](https://…)`; other images stay Markdown
const IMAGE = /^\s*!\[([^\]]*)\]\((https:\/\/[^\s)]+)(?:\s+"[^"]*")?\)\s*$/;

/** Release notes cut into Markdown runs and the screenshots between them. */
export function splitNotes(body: string): NotePart[] {
  const parts: NotePart[] = [];
  let text: string[] = [];
  const flush = () => {
    if (text.join("").trim()) parts.push({ kind: "text", text: text.join("\n") });
    text = [];
  };
  for (const line of body.split("\n")) {
    const image = line.match(IMAGE);
    if (!image) {
      text.push(line);
      continue;
    }
    flush();
    parts.push({ kind: "image", src: image[2], alt: image[1] });
  }
  flush();
  return parts;
}
