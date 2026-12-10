// Adapted from Trame protocol/html.ts (licenses/trame-MIT.txt).

export const HTML_BLOCK_MAX_BYTES = 512 * 1024;
export const HTML_DATA_MAX_BYTES = 64 * 1024;
// Each chunk goes through WebKit as an escaped JSON string.
const CHUNK_SIZE = 8 * 1024;
const MAX_CHUNKS = HTML_DATA_MAX_BYTES / CHUNK_SIZE;
const encoder = new TextEncoder();

export function htmlSourceError(source: string): string | undefined {
  if (encoder.encode(source).length > HTML_BLOCK_MAX_BYTES) {
    return "The HTML document exceeds 512 KB. Trim it or use a folder block.";
  }
}

function jsonData(value: unknown): string | undefined {
  try {
    const json = JSON.stringify(value);
    if (json !== undefined && encoder.encode(json).length <= HTML_DATA_MAX_BYTES) return json;
  } catch {
    // Cyclic and non-JSON data cannot be stored on a block.
  }
}

export function htmlBlockDocument(source: string, data: unknown): string {
  const encoded = jsonData(data);
  const safe = JSON.stringify(encoded)?.replace(/[<\u2028\u2029]/g, char => `\\u${char.charCodeAt(0).toString(16).padStart(4, "0")}`);
  const initial = safe === undefined ? "undefined" : `JSON.parse(${safe})`;
  return `<style>:root{--trame-bg:#0f1115;--trame-card:#181b22;--trame-ink:#e6e9ef;--trame-muted:#9aa3b2;--trame-accent:#c98a63;--trame-line:#2a2f3a}</style>` +
    `<script>(() => {
      const host = window.trame;
      const encoder = new TextEncoder();
      window.trame = Object.freeze({
        ...host,
        data: ${initial},
        send(data) {
          let text;
          try { text = JSON.stringify(data); } catch { return; }
          if (text === undefined || encoder.encode(text).byteLength > ${HTML_DATA_MAX_BYTES}) return;
          const count = Math.ceil(text.length / ${CHUNK_SIZE});
          for (let i = 0; i < count; i++) {
            host.postMessage({trame: "html-data", i, count, text: text.slice(i * ${CHUNK_SIZE}, (i + 1) * ${CHUNK_SIZE})});
          }
        }
      });
      window.addEventListener("load", () => setTimeout(() => window.dispatchEvent(new Event("trame:init")), 0), {once: true});
    })()</script>` + source;
}

export function htmlDataReceiver(onData: (data: unknown) => void) {
  let parts: string[] = [];
  let total = 0;
  return (message: unknown) => {
    if (typeof message !== "object" || message === null || !("trame" in message) || message.trame !== "html-data") return;
    const { i, count, text } = message as Record<string, unknown>;
    if (typeof count !== "number" || !Number.isInteger(count) || count < 1 || count > MAX_CHUNKS ||
      typeof text !== "string" || !text.length || text.length > CHUNK_SIZE) {
      parts = [];
      return;
    }
    if (i === 0) { parts = []; total = count; }
    if (i !== parts.length || count !== total || (parts.length < total - 1 && text.length !== CHUNK_SIZE)) {
      parts = [];
      return;
    }
    parts.push(text);
    if (parts.length !== total) return;
    const json = parts.join("");
    parts = [];
    if (encoder.encode(json).length > HTML_DATA_MAX_BYTES) return;
    let data: unknown;
    try { data = JSON.parse(json); } catch { return; }
    onData(data);
  };
}
