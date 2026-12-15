/** A screenshot or GIF of the notes, captioned by the bullet just above it. */
export type Highlight = { title: string; text: string; src: string; alt: string };
export type ReleaseNotes = { highlights: Highlight[]; changes: string; count: number };

// a line that is only `![alt](https://…)`; other images stay Markdown
const IMAGE = /^\s*!\[([^\]]*)\]\((https:\/\/[^\s)]+)(?:\s+"[^"]*")?\)\s*$/;
const BULLET = /^[-*]\s/;
const LEAD = /^[-*]\s+\*\*(.+?)\*\*\s*(.*)$/;
// install and maintenance notes, not features
const DROPPED = /^##\s+(Other|Upgrading)\b/i;

const plain = (text: string) =>
  text
    .replace(/\s*\((?:#\d+(?:,\s*|\s+and\s+)?)+\)/g, "")
    .replace(/\*\*|`/g, "")
    .trim();

function highlight(bullet: string | null, src: string, alt: string): Highlight {
  const lead = bullet?.match(LEAD);
  if (!lead) return { title: alt, text: "", src, alt };
  const rest = plain(lead[2]);
  return {
    title: plain(lead[1]).replace(/\.$/, ""),
    text: rest.match(/^.*?[.!?](?=\s|$)/)?.[0] ?? rest,
    src,
    alt,
  };
}

/** A release's highlights and its changes as a Markdown list, without the install sections or prose. */
export function parseNotes(body: string): ReleaseNotes {
  const highlights: Highlight[] = [];
  const changes: string[] = [];
  let dropped = false;
  let bullet: string | null = null;
  let count = 0;
  for (const line of body.split("\n")) {
    if (line.startsWith("## ")) {
      dropped = DROPPED.test(line);
      bullet = null;
      if (!dropped) changes.push("", line.replace(/\s*\(built from source\)/i, ""), "");
      continue;
    }
    if (dropped) continue;
    const image = line.match(IMAGE);
    if (image) {
      highlights.push(highlight(bullet, image[2], image[1]));
    } else if (BULLET.test(line)) {
      bullet = line;
      count += 1;
      changes.push(line);
    } else if (bullet && /^\s+\S/.test(line)) {
      changes.push(line);
    } else if (line.trim()) {
      bullet = null;
    }
  }
  // a heading left with no bullet under it goes
  const text = changes.join("\n").replace(/^## .*\n\n(?=\n## |\s*$)/gm, "").replace(/\n{3,}/g, "\n\n").trim();
  return { highlights, changes: text, count };
}

const parts = (version: string) => version.split(".").map((part) => Number.parseInt(part, 10) || 0);

/** Whether version `a` is newer than `b`. */
export function newer(a: string, b: string): boolean {
  const [x, y] = [parts(a), parts(b)];
  for (let i = 0; i < Math.max(x.length, y.length); i++) {
    if ((x[i] ?? 0) !== (y[i] ?? 0)) return (x[i] ?? 0) > (y[i] ?? 0);
  }
  return false;
}
