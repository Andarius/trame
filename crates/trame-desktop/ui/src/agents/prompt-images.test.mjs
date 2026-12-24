// Copyright (c) 2026 Julien Brayere
// SPDX-License-Identifier: MIT
import assert from "node:assert/strict";
import { test } from "node:test";
import { imageType, MAX_IMAGE_BYTES, takeImages } from "./prompt-images.ts";

const PNG = "\x89PNG\r\n\x1a\n", JPEG = "\xff\xd8\xff\xe0";
const file = (name, head, size = 20, type = "image/png") =>
  new File([Uint8Array.from(head.padEnd(size, "\0"), (c) => c.charCodeAt(0))], name, { type });
const u16 = (n) => String.fromCharCode(n >> 8, n & 255);
// headers up to the size: a JPEG's comes after its other segments
const pngOf = (w, h) => `${PNG}\0\0\0\rIHDR\0\0${u16(w)}\0\0${u16(h)}`;
const jpegOf = (w, h) => `${JPEG}\0\x04ab\xff\xc0\0\x11\x08${u16(h)}${u16(w)}`;
const png = (name, size = 30) => file(name, pngOf(1200, 800), size);
// the host's canvas: a lossless WebP stays as large as `webp`, a JPEG gets as small as `jpeg`
const host = ({ webp = 10, jpeg = 10 } = {}) => async (_image, { type }) =>
  new Blob([new Uint8Array(type === "image/webp" ? webp : type === "image/jpeg" ? jpeg : 1)], { type });
const broken = async () => {
  throw new Error("bad header");
};

test("an image is known by its bytes, not by its name", () => {
  for (const [head, type] of [
    [PNG, "image/png"],
    [JPEG, "image/jpeg"],
    ["GIF89a", "image/gif"],
    ["RIFF\x10\0\0\0WEBPVP8 ", "image/webp"],
    ["RIFF\x10\0\0\0WAVEfmt ", null],
    ["<svg xmlns=", null],
    ["", null],
  ]) assert.equal(imageType(Uint8Array.from(head, (c) => c.charCodeAt(0))), type, head);
});

test("a message takes what an agent can read, up to its limit, and says why the rest is out", async () => {
  const big = MAX_IMAGE_BYTES + 1;
  const six = Array.from({ length: 6 }, (_, i) => png(`${i}.png`));
  for (const [name, held, files, resize, taken, said] of [
    ["a wrong extension", 0, [file("shot.png", jpegOf(1200, 800), 30)], host(), [["shot.png", "image/jpeg", 30]], null],
    ["just within the pixels", 0, [file("wide.png", pngOf(2560, 1440), 30)], host(), [["wide.png", "image/png", 30]], null],
    ["few bytes, too tall", 0, [file("page.png", pngOf(1400, 2561), 30), file("photo.jpg", jpegOf(4000, 3000), 30, "image/jpeg")], host(),
      [["page.png", "image/webp", 10], ["photo.jpg", "image/webp", 10]], null],
    ["lossless first", 0, [png("big.png", big)], host(), [["big.png", "image/webp", 10]], null],
    ["then JPEG", 0, [png("photo.png", big)], host({ webp: big }), [["photo.png", "image/jpeg", 10]], null],
    ["never small enough", 0, [png("huge.png", big)], host({ webp: big, jpeg: big }), [], "huge.png is too large: it could not be shrunk under 3.5 MB."],
    ["damaged", 0, [png("half.png")], broken, [], "half.png can't be read: the file looks damaged."],
    ["a refused file takes no seat", 4, [file("notes.pdf", "%PDF-1.7"), ...six.slice(0, 3)], host(),
      [["0.png", "image/png", 30], ["1.png", "image/png", 30]],
      "notes.pdf is not a PNG, JPEG, WebP or GIF image. 6 images at most in one message: 1 left out."],
  ]) {
    const seats = { taken: held };
    const got = [];
    assert.equal(await takeImages(files, seats, resize, (i) => got.push([i.name, i.blob.type, i.blob.size])), said, name);
    assert.deepEqual([got, seats.taken], [taken, held + taken.length], name);
  }
});

test("two quick pastes share one limit", async () => {
  const seats = { taken: 0 };
  const got = [];
  const paste = () => takeImages([png("a.png"), png("b.png"), png("c.png"), png("d.png")], seats, host(), (i) => got.push(i));
  await Promise.all([paste(), paste()]);
  assert.equal(got.length, 6);
});
