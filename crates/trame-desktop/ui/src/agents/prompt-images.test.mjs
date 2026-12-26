// Copyright (c) 2026 Julien Brayere
// SPDX-License-Identifier: MIT
import assert from "node:assert/strict";
import { test } from "node:test";
import { dropName, fitIn, imageSize, imageType, insertName, MAX_IMAGE_BYTES, picturesOf, rowLayout, takeImages } from "./prompt-images.ts";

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

test("an image's size is read from its header", () => {
  const riff = (kind, rest) => `RIFF\0\0\0\0WEBPVP8${kind}\0\0\0\0${rest}`;
  for (const [name, head, type, width, height] of [
    ["PNG", pngOf(900, 1200), "image/png", 900, 1200],
    ["JPEG", jpegOf(4000, 3000), "image/jpeg", 4000, 3000],
    ["GIF", "GIF89a\x20\x03\x58\x02", "image/gif", 800, 600],
    ["WebP", riff(" ", "\0\0\0\x9d\x01\x2a\x20\x03\x58\x02"), "image/webp", 800, 600],
    ["lossless WebP", riff("L", "\x2f\x1f\xc3\x95\0"), "image/webp", 800, 600],
    ["extended WebP", riff("X", "\0\0\0\0\x1f\x03\0\x57\x02\0"), "image/webp", 800, 600],
    ["cut short", JPEG, "image/jpeg", NaN, NaN],
  ]) assert.deepEqual(imageSize(Uint8Array.from(head, (c) => c.charCodeAt(0)), type), { width, height }, name);
});

test("the run gets a small picture of each image, or none at all", async () => {
  const sized = (sizes) => async (_image, { type }) => new Blob([new Uint8Array(sizes[type])], { type });
  const long = `${"é🙂".repeat(120)}.png`;
  for (const [name, files, pasted, resize, want] of [
    ["PNG", [png("a.png")], false, sized({ "image/png": 9000 }), [["a.png", "image/png"]]],
    ["JPEG when PNG is over the limit", [png("a.png")], false, sized({ "image/png": 13000, "image/jpeg": 4000 }), [["a.png", "image/jpeg"]]],
    ["never small enough", [png("a.png")], false, sized({ "image/png": 13000, "image/jpeg": 13000 }), undefined],
    ["a long name", [png(long)], false, sized({ "image/png": 1 }), [["é🙂".repeat(100), "image/png"]]],
    ["a picture copied by itself", [png("image.png"), png("a.png")], true, sized({ "image/png": 1 }), [["Pasted image", "image/png"], ["a.png", "image/png"]]],
    ["a picked file of that name", [png("image.png")], false, sized({ "image/png": 1 }), [["image.png", "image/png"]]],
  ]) {
    const got = [];
    assert.equal(await takeImages(files, { taken: 0 }, resize, (i) => got.push(i), pasted), null, name);
    const pictures = picturesOf(got);
    assert.deepEqual(pictures?.map((p) => [p.name, p.thumb.slice(5, p.thumb.indexOf(";"))]), want, name);
    for (const p of pictures ?? []) assert.deepEqual([p.width, p.height, p.thumb.length <= 16384], [1200, 800, true], name);
  }
});

test("an image is named at the cursor, apart from the words around it", () => {
  for (const [text, want] of [
    ["|", "[image 2]|"],
    ["see|", "see [image 2]|"],
    ["see |", "see [image 2]|"],
    ["|is wrong", "[image 2] |is wrong"],
    ["see|and", "see [image 2] |and"],
    ["see | and", "see [image 2]| and"],
    ["see|, then", "see [image 2]|, then"],
    ["(|)", "([image 2]|)"],
    ["a\n|\nb", "a\n[image 2]|\nb"],
    ["see <this> one", "see [image 2]| one"],
  ]) {
    const start = text.search(/[|<]/), end = text.includes("<") ? text.indexOf(">") - 1 : start;
    const { text: got, caret } = insertName(text.replace(/[|<>]/g, ""), { start, end }, 2);
    assert.equal(`${got.slice(0, caret)}|${got.slice(caret)}`, want, text);
  }
});

test("a name never points at another image once one is removed", () => {
  for (const [text, want] of [
    ["", ""],
    ["no name, see [1] and [image x]", "no name, see [1] and [image x]"],
    ["[image 1], [image 2], [image 3], [image 6]", "[image 1],, [image 2], [image 5]"],
    ["compare [image 2] with [image 3]", "compare with [image 2]"],
    ["[image 2] is wrong", "is wrong"],
    ["see [image 2].", "see."],
    ["see [image 2]", "see"],
    ["a [image 2] [image 2] b", "a b"],
    ["a\n[image 2]\nb", "a\n\nb"],
    ["[Image 3] and [image 12]", "[Image 2] and [image 11]"],
  ]) assert.equal(dropName(text, 2), want, text);
});

test("rows go in two columns only when both have room", () => {
  for (const [n, width, want] of [
    [1, 380, { columns: 1, names: true, sizes: true }],
    [3, 1200, { columns: 1, names: true, sizes: true }],
    [4, 1200, { columns: 2, names: true, sizes: true }],
    [6, 560, { columns: 2, names: true, sizes: false }],
    [6, 380, { columns: 1, names: true, sizes: true }],
    [2, 260, { columns: 1, names: true, sizes: false }],
    [6, 128, { columns: 1, names: false, sizes: false }],
    // before the box is measured
    [6, 0, { columns: 1, names: true, sizes: false }],
  ]) assert.deepEqual(rowLayout(n, width), want, `${n} in ${width}`);
});

test("an image is drawn whole and never enlarged", () => {
  for (const [w, h, want] of [
    [1200, 800, { width: 600, height: 400 }],
    [900, 1200, { width: 300, height: 400 }],
    [32, 32, { width: 32, height: 32 }],
    [2560, 2, { width: 600, height: 1 }],
  ]) assert.deepEqual(fitIn({ width: w, height: h }, 600, 400), want, `${w}×${h}`);
});
