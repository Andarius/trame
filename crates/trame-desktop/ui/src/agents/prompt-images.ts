// Copyright (c) 2026 Julien Brayere
// SPDX-License-Identifier: MIT

// The images of a message: which files are taken, how a large one is shrunk, what is said about the others, and how
// its text names them.
import type { Picture } from "../api";

export const MAX_IMAGES = 6;
export const MAX_IMAGE_BYTES = 3.5 * 1024 * 1024;
// past 20 images in a conversation, Claude refuses any over 3000 px, and so every later turn
export const MAX_IMAGE_SIDE = 2560;
export const IMAGE_TYPES = ["image/png", "image/jpeg", "image/webp", "image/gif"];
// sharp in the box's rows and in the conversation at any scale
const THUMB_SIDE = 96;
// what a run keeps of one, as a data URL
const MAX_THUMB = 16 * 1024;
const MAX_NAME = 200;

type Size = { width: number; height: number };
/** `width` and `height` are those of `blob`, as it is sent; `thumb` is empty when none could be made. */
export type PromptImage = Size & { name: string; blob: Blob; thumb: string };
export type Resize = (image: Blob, to: { maxSide: number; type: string; quality?: number }) => Promise<Blob>;

export const imageCount = (n: number) => `${n} image${n === 1 ? "" : "s"}`;

/** The type an image's first bytes say, whatever its name claims. */
export function imageType(bytes: Uint8Array): string | null {
  const head = String.fromCharCode(...bytes.subarray(0, 12));
  if (head.startsWith("\x89PNG\r\n\x1a\n")) return "image/png";
  if (head.startsWith("\xff\xd8\xff")) return "image/jpeg";
  if (/^RIFF[^]{4}WEBP/.test(head)) return "image/webp";
  return /^GIF8[79]a/.test(head) ? "image/gif" : null;
}

/** The size in pixels that an image's header gives; NaN when it gives none. */
export function imageSize(b: Uint8Array, type: string): Size {
  const big = (i: number, n: number): number => (n ? big(i, n - 1) * 256 + b[i + n - 1] : 0);
  const little = (i: number, n: number): number => (n ? little(i + 1, n - 1) * 256 + b[i] : 0);
  if (type === "image/png") return { width: big(16, 4), height: big(20, 4) };
  if (type === "image/gif") return { width: little(6, 2), height: little(8, 2) };
  if (type === "image/webp") {
    const kind = String.fromCharCode(b[15]);
    if (kind === "X") return { width: little(24, 3) + 1, height: little(27, 3) + 1 };
    if (kind === "L") return { width: (little(21, 2) & 0x3fff) + 1, height: ((little(22, 3) >> 6) & 0x3fff) + 1 };
    return { width: little(26, 2) & 0x3fff, height: little(28, 2) & 0x3fff };
  }
  // JPEG: its size is in the first frame header, after any number of other segments
  for (let i = 2; b[i] === 0xff;) {
    const marker = b[i + 1];
    if (marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker)) return { width: big(i + 7, 2), height: big(i + 5, 2) };
    i += marker === 0xff ? 1 : 2 + big(i + 2, 2);
  }
  return { width: NaN, height: NaN };
}

/** `image` re-encoded within `max` bytes, at the first of `sides` that gets there; null when none does. */
export async function shrinkImage(image: Blob, max: number, sides: number[], resize: Resize): Promise<Blob | null> {
  for (const maxSide of sides) {
    // the host writes WebP losslessly, so photos usually fall back to JPEG
    for (const type of ["image/webp", "image/jpeg"]) {
      const blob = await resize(image, { maxSide, type, quality: 0.9 });
      if (blob.type === type && blob.size <= max) return blob;
    }
  }
  return null;
}

export async function dataUrl(image: Blob): Promise<string> {
  const bytes = new Uint8Array(await image.arrayBuffer());
  let binary = "";
  for (let i = 0; i < bytes.length; i += 0x2000) binary += String.fromCharCode(...bytes.subarray(i, i + 0x2000));
  return `data:${image.type || "image/png"};base64,${btoa(binary)}`;
}

// a file that can't be drawn at all rejects
async function smallPicture(image: Blob, resize: Resize): Promise<string> {
  const png = await resize(image, { maxSide: THUMB_SIDE, type: "image/png" }).then(dataUrl);
  if (png.length <= MAX_THUMB) return png;
  const jpeg = await resize(image, { maxSide: THUMB_SIDE, type: "image/jpeg", quality: 0.8 }).then(dataUrl, () => "");
  return jpeg.length <= MAX_THUMB ? jpeg : "";
}

/** What the run keeps of a message's images, one for each; undefined when one has no small picture. */
export function picturesOf(images: PromptImage[]): Picture[] | undefined {
  if (!images.length || images.some((image) => !image.thumb)) return undefined;
  // by whole characters: half of one is no valid text
  return images.map(({ name, width, height, thumb }) => ({ name: [...name].slice(0, MAX_NAME).join(""), width, height, thumb }));
}

async function readImage(file: File, resize: Resize, pasted: boolean): Promise<PromptImage> {
  // the host names a picture that was copied by itself after its type
  const name = pasted && /^image\.(png|jpeg|webp|gif)$/.test(file.name) ? "Pasted image" : file.name || "The image";
  const bytes = new Uint8Array(await file.arrayBuffer());
  const type = imageType(bytes);
  if (!type) throw new Error(`${name} is not a PNG, JPEG, WebP or GIF image.`);
  const damaged = () => {
    throw new Error(`${name} can't be read: the file looks damaged.`);
  };
  const image = file.type === type ? file : new Blob([file], { type });
  const size = imageSize(bytes, type);
  const fits = image.size <= MAX_IMAGE_BYTES && Math.max(size.width, size.height) <= MAX_IMAGE_SIDE;
  const blob = fits ? image : await shrinkImage(image, MAX_IMAGE_BYTES, [MAX_IMAGE_SIDE, 1600], resize).catch(damaged);
  if (!blob) throw new Error(`${name} is too large: it could not be shrunk under 3.5 MB.`);
  const sent = fits ? size : imageSize(new Uint8Array(await blob.arrayBuffer()), blob.type);
  return { ...sent, name, blob, thumb: await smallPicture(blob, resize).catch(damaged) };
}

/**
 * Reads `files` one by one, giving each good image to `onImage`; returns why the others were left out.
 * `seats` counts the images the message holds or is reading, so two quick pastes share one limit.
 */
export async function takeImages(
  files: File[], seats: { taken: number }, resize: Resize, onImage: (image: PromptImage) => void, pasted = false,
) {
  const said: string[] = [];
  let left = 0;
  for (const file of files) {
    if (seats.taken >= MAX_IMAGES) {
      left++;
      continue;
    }
    seats.taken++;
    try {
      onImage(await readImage(file, resize, pasted));
    } catch (e) {
      seats.taken--;
      said.push(e instanceof Error ? e.message : String(e));
    }
  }
  if (left) said.push(`${imageCount(MAX_IMAGES)} at most in one message: ${left} left out.`);
  return said.join(" ") || null;
}

// whether a space belongs between two pieces of text: not at an end, nor inside a bracket or before a full stop
const apart = (before: string, after: string) =>
  !!before && !!after && !/[\s([{"'“‘«]$/.test(before) && !/^[\s.,;:!?)\]}"'”’»]/.test(after) ? " " : "";

/** Puts the name of image `n` in `text` over what is selected; `caret` is where to type on. */
export function insertName(text: string, { start, end }: { start: number; end: number }, n: number) {
  const before = text.slice(0, start), after = text.slice(end), name = `[image ${n}]`;
  const added = apart(before, name) + name + apart(name, after);
  return { text: before + added + after, caret: before.length + added.length };
}

/** `text` once image `n` is removed: its name goes, and the images after it take their new number. */
export function dropName(text: string, n: number): string {
  const gone = new RegExp(`( ?)\\[image ${n}\\](?: \\[image ${n}\\])*( ?)`, "gi");
  return text
    .replace(gone, (all, lead: string, trail: string, at: number) =>
      lead || trail ? apart(text.slice(0, at), text.slice(at + all.length)) : "")
    .replace(/(\[image )(\d+)\]/gi, (all, open: string, number: string) => Number(number) > n ? `${open}${Number(number) - 1}]` : all);
}

/** How the rows of `n` images fill a box `width` wide at scale 1, and what they have room for; a row's title has it all. */
export function rowLayout(n: number, width: number): { columns: 1 | 2; names: boolean; sizes: boolean } {
  // a number, a picture, two buttons and their gaps take 150 px: 70 more show some of the name
  const columns = n > 3 && width >= 440 ? 2 : 1;
  const row = width / columns;
  // 0: not measured yet
  return { columns, names: !width || row >= 190, sizes: row >= 300 };
}

/** The size at which an image is drawn whole in `width` by `height`, never enlarged. */
export function fitIn(image: Size, width: number, height: number): Size {
  const scale = Math.min(1, width / image.width, height / image.height);
  return { width: Math.max(1, Math.round(image.width * scale)), height: Math.max(1, Math.round(image.height * scale)) };
}
