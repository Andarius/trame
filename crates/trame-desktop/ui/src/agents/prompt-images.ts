// Copyright (c) 2026 Julien Brayere
// SPDX-License-Identifier: MIT

// The images of a message: which files are taken, how a large one is shrunk, and what is said about the others.

export const MAX_IMAGES = 6;
export const MAX_IMAGE_BYTES = 3.5 * 1024 * 1024;
// past 20 images in a conversation, Claude refuses any over 3000 px, and so every later turn
export const MAX_IMAGE_SIDE = 2560;
export const IMAGE_TYPES = ["image/png", "image/jpeg", "image/webp", "image/gif"];
// sharp in the box's tiles at any scale, and small enough to be drawn from a data URL
const THUMB_SIDE = 256;

export type PromptImage = { name: string; blob: Blob; thumb: string };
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

/** The longer side in pixels that an image's header gives; NaN when it gives none. */
export function longSide(b: Uint8Array, type: string): number {
  const big = (i: number, n: number): number => (n ? big(i, n - 1) * 256 + b[i + n - 1] : 0);
  const little = (i: number, n: number): number => (n ? little(i + 1, n - 1) * 256 + b[i] : 0);
  if (type === "image/png") return Math.max(big(16, 4), big(20, 4));
  if (type === "image/gif") return Math.max(little(6, 2), little(8, 2));
  if (type === "image/webp") {
    const kind = String.fromCharCode(b[15]);
    if (kind === "X") return Math.max(little(24, 3), little(27, 3)) + 1;
    if (kind === "L") return Math.max(little(21, 2) & 0x3fff, (little(22, 3) >> 6) & 0x3fff) + 1;
    return Math.max(little(26, 2) & 0x3fff, little(28, 2) & 0x3fff);
  }
  // JPEG: its size is in the first frame header, after any number of other segments
  for (let i = 2; b[i] === 0xff;) {
    const marker = b[i + 1];
    if (marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker)) return Math.max(big(i + 5, 2), big(i + 7, 2));
    i += marker === 0xff ? 1 : 2 + big(i + 2, 2);
  }
  return NaN;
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

async function readImage(file: File, resize: Resize): Promise<PromptImage> {
  const name = file.name || "The image";
  const bytes = new Uint8Array(await file.arrayBuffer());
  const type = imageType(bytes);
  if (!type) throw new Error(`${name} is not a PNG, JPEG, WebP or GIF image.`);
  const damaged = () => {
    throw new Error(`${name} can't be read: the file looks damaged.`);
  };
  const image = file.type === type ? file : new Blob([file], { type });
  const fits = image.size <= MAX_IMAGE_BYTES && longSide(bytes, type) <= MAX_IMAGE_SIDE;
  const blob = fits ? image : await shrinkImage(image, MAX_IMAGE_BYTES, [MAX_IMAGE_SIDE, 1600], resize).catch(damaged);
  if (!blob) throw new Error(`${name} is too large: it could not be shrunk under 3.5 MB.`);
  return { name, blob, thumb: await resize(blob, { maxSide: THUMB_SIDE, type: "image/png" }).then(dataUrl).catch(damaged) };
}

/**
 * Reads `files` one by one, giving each good image to `onImage`; returns why the others were left out.
 * `seats` counts the images the message holds or is reading, so two quick pastes share one limit.
 */
export async function takeImages(files: File[], seats: { taken: number }, resize: Resize, onImage: (image: PromptImage) => void) {
  const said: string[] = [];
  let left = 0;
  for (const file of files) {
    if (seats.taken >= MAX_IMAGES) {
      left++;
      continue;
    }
    seats.taken++;
    try {
      onImage(await readImage(file, resize));
    } catch (e) {
      seats.taken--;
      said.push(e instanceof Error ? e.message : String(e));
    }
  }
  if (left) said.push(`${imageCount(MAX_IMAGES)} at most in one message: ${left} left out.`);
  return said.join(" ") || null;
}
