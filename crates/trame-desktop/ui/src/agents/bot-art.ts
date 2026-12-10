// Copyright (c) 2026 Julien Brayere
// SPDX-License-Identifier: MIT

// Adapted from Trame app/web/src/agents/bot-art.tsx and bot-faces.tsx (licenses/trame-MIT.txt).
import type { Face } from "./bot-api.ts";

export type ArtStyle = "s" | "c" | "b";
export const artStyle = (face: Face): ArtStyle | null => (face[0] === "f" ? null : (face[0] as ArtStyle));
const variant = (face: Face) => Number(face[1]) - 1;

// The drawing becomes an SVG data URL; resvg reads hsl() alpha only in the comma form.
const hsl = (h: number, s: number, l: number, a = 1) => a === 1 ? `hsl(${h} ${s}% ${l}%)` : `hsla(${h}, ${s}%, ${l}%, ${a})`;

type Tones = { light: string; ink: string; glint: string; pale: string };

// glossy creatures, no tile: outline, then eyes and mouth
const SPRITES: { body: string; extra?: (c: Tones) => string; features: (c: Tones) => string }[] = [
  {
    body: "M55 12L75 24Q82 28 82 36V60Q82 68 75 72L55 84Q48 88 41 84L21 72Q14 68 14 60V36Q14 28 21 24L41 12Q48 8 55 12Z",
    features: (c) => `
      <rect x="33" y="38" width="8" height="13" rx="4" fill="${c.ink}"/>
      <rect x="55" y="38" width="8" height="13" rx="4" fill="${c.ink}"/>
      <circle cx="38.5" cy="42" r="1.7" fill="${c.glint}"/>
      <circle cx="60.5" cy="42" r="1.7" fill="${c.glint}"/>
      <rect x="40" y="67" width="16" height="4" rx="2" fill="${c.pale}" opacity=".88"/>`,
  },
  {
    body: "M24 16H50Q58 16 58 24V30Q58 38 66 38H74Q82 38 82 46V74Q82 86 70 86H24Q12 86 12 74V28Q12 16 24 16Z",
    extra: (c) => `<rect x="66" y="10" width="18" height="18" rx="5" fill="${c.light}"/>`,
    features: (c) => `
      <rect x="29" y="44" width="10" height="11" rx="3" fill="${c.ink}"/>
      <rect x="53" y="44" width="10" height="11" rx="3" fill="${c.ink}"/>
      <rect x="35" y="46.5" width="2.8" height="2.8" rx=".9" fill="${c.glint}"/>
      <rect x="59" y="46.5" width="2.8" height="2.8" rx=".9" fill="${c.glint}"/>
      <rect x="40" y="69" width="12" height="4" rx="2" fill="${c.pale}" opacity=".88"/>`,
  },
  {
    body: "M48 8C56 8 61 23 67 29C73 35 88 40 88 48C88 56 73 61 67 67C61 73 56 88 48 88C40 88 35 73 29 67C23 61 8 56 8 48C8 40 23 35 29 29C35 23 40 8 48 8Z",
    features: (c) => `
      <ellipse cx="38" cy="46" rx="4.5" ry="5.8" fill="${c.ink}"/>
      <ellipse cx="58" cy="46" rx="4.5" ry="5.8" fill="${c.ink}"/>
      <circle cx="39.6" cy="43.8" r="1.7" fill="${c.glint}"/>
      <circle cx="59.6" cy="43.8" r="1.7" fill="${c.glint}"/>
      <path d="M48 58L51.5 61.5L48 65L44.5 61.5Z" fill="${c.pale}" opacity=".9"/>`,
  },
  {
    body: "M14 48A34 34 0 0 1 82 48V72Q82 86 68 86H28Q14 86 14 72Z",
    features: (c) => `
      <circle cx="36" cy="48" r="6.2" fill="${c.ink}"/>
      <circle cx="60" cy="48" r="6.2" fill="${c.ink}"/>
      <circle cx="38" cy="45.6" r="1.9" fill="${c.glint}"/>
      <circle cx="62" cy="45.6" r="1.9" fill="${c.glint}"/>
      <path d="M41 67Q48 73 55 67" stroke="${c.pale}" stroke-width="4" fill="none" stroke-linecap="round" opacity=".9"/>`,
  },
];

// symmetric ink blots with pale eyes
const BLOTS: { body: string; eyes: (fill: string, ink: string) => string }[] = [
  {
    body: "M48 16c10 0 14 10 22 10s18 6 16 18c-2 10-12 12-12 20s8 18-4 20c-10 2-14-8-22-8s-12 10-22 8c-12-2-4-12-4-20s-10-10-12-20c-2-12 8-18 16-18s12-10 22-10z",
    eyes: (fill) => `<ellipse cx="36" cy="46" rx="6" ry="8" fill="${fill}"/><ellipse cx="60" cy="46" rx="6" ry="8" fill="${fill}"/>`,
  },
  {
    body: "M48 24c8 0 12-14 22-12s12 16 8 26c8 6 10 20 2 28s-18 4-22 14c-4 6-16 6-20 0-4-10-14-6-22-14s-6-22 2-28c-4-10-2-24 8-26s14 12 22 12z",
    eyes: (fill) => `<rect x="30" y="42" width="11" height="11" rx="2" fill="${fill}"/><rect x="55" y="42" width="11" height="11" rx="2" fill="${fill}"/>`,
  },
  {
    body: "M48 10c7 0 10 14 18 16s18-4 20 8c2 10-8 16-8 24s10 18 0 24c-8 5-16-4-20 2-4 6-16 6-20 0-4-6-12 3-20-2-10-6 0-16 0-24s-10-14-8-24c2-12 12-6 20-8s11-16 18-16z",
    eyes: (fill) => `<path d="M36 40l7 8-7 8-7-8z" fill="${fill}"/><path d="M60 40l7 8-7 8-7-8z" fill="${fill}"/>`,
  },
  {
    body: "M48 14c8 0 10 8 18 8s20 2 20 14c0 9-9 11-9 18s11 12 7 22c-4 9-15 4-21 7-5 3-10 5-15 5s-10-2-15-5c-6-3-17 2-21-7-4-10 7-15 7-22s-9-9-9-18c0-12 12-14 20-14s10-8 18-8z",
    eyes: (fill, ink) => `
      <circle cx="36" cy="46" r="7.5" fill="${fill}"/><circle cx="60" cy="46" r="7.5" fill="${fill}"/>
      <circle cx="37.5" cy="47" r="3.2" fill="${ink}"/><circle cx="58.5" cy="47" r="3.2" fill="${ink}"/>`,
  },
];

// solid shapes with eyes cut out, on a chamfered chip
const CHIPS: ((c: string, d: string, soft: string, k: number) => string)[] = [
  (c, d) => `
    <rect x="9" y="9.5" width="9" height="16.5" rx="4.5" fill="${c}"/>
    <rect x="22" y="9.5" width="9" height="16.5" rx="4.5" fill="${c}"/>
    <rect x="16.5" y="15.5" width="7" height="4.5" fill="${c}"/>
    <rect x="12" y="13.2" width="3" height="9" rx="1.5" fill="${d}"/>
    <rect x="25" y="13.2" width="3" height="9" rx="1.5" fill="${d}"/>
    <rect x="15" y="28" width="10" height="2.4" rx="1.2" fill="${c}"/>`,
  (c, d, soft, k) => `
    <path d="M7 14.5L10.5 11H29.5L33 14.5V21.5L29.5 25H10.5L7 21.5Z" fill="${c}"/>
    <rect x="5" y="16" width="2" height="4" rx="1" fill="${soft}"/>
    <rect x="33" y="16" width="2" height="4" rx="1" fill="${soft}"/>
    <rect x="10.5" y="15" width="19" height="6" rx="3" fill="${d}"/>
    <circle cx="${20 + ((k % 3) - 1) * 4.5}" cy="18" r="2.1" fill="${c}"/>`,
  (c, d) => `
    <path d="M20 8.5L31 14V22L20 28.5L9 22V14Z" fill="${c}"/>
    <path d="M12 15.5L18.5 18L13 20.5Z" fill="${d}"/>
    <path d="M28 15.5L21.5 18L27 20.5Z" fill="${d}"/>
    <circle cx="20" cy="24" r="2" fill="${d}"/>`,
  (c, d) => `
    <circle cx="20" cy="17.5" r="9.5" fill="${c}"/>
    <circle cx="20" cy="17.5" r="5.2" fill="${d}"/>
    <circle cx="20" cy="17.5" r="2.2" fill="${c}"/>
    <rect x="14" y="29.5" width="12" height="2.4" rx="1.2" fill="${c}"/>`,
];

const svg = (view: number, body: string, px: number) =>
  `<svg xmlns="http://www.w3.org/2000/svg" width="${px}" height="${px}" viewBox="0 0 ${view} ${view}">${body}</svg>`;

// A generated bot drawn whole (no tile behind it) as SVG markup; `detail` adds what only shows from 40px up.
export function botArtSvg(face: Face, hue: number, detail: boolean, px: number): string {
  const i = variant(face);
  const style = artStyle(face);
  if (style === "c") {
    const [c, d] = [hsl(hue, 58, 66), hsl(hue, 32, 22)];
    const tint = (a: number) => hsl(hue, 58, 62, a);
    const pins = detail
      ? [0, 1, 2].map((p) =>
        `<rect x="${14.4 + p * 4.5}" y="5" width="2.2" height="1.6" rx=".8" fill="${(hue >> p) & 1 ? c : tint(0.24)}"/>`
      ).join("")
      : "";
    return svg(
      40,
      `<path d="M8 1.5H32L38.5 8V26L26 38.5H8L1.5 32V8Z" fill="${tint(0.12)}" stroke="${tint(0.45)}" stroke-width="1.5"/>${pins}${CHIPS[i](c, d, tint(0.6), hue)}`,
      px,
    );
  }
  if (style === "b") {
    const blot = BLOTS[i];
    return svg(
      96,
      `<defs><linearGradient id="g" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="${hsl(hue, 85, 62)}"/><stop offset="1" stop-color="${hsl(hue + 35, 78, 46)}"/></linearGradient></defs>
      <path d="${blot.body}" fill="url(#g)"/>${blot.eyes(hsl(hue, 100, 96), hsl(hue, 30, 12))}`,
      px,
    );
  }
  const sprite = SPRITES[i];
  const tones: Tones = { light: hsl(hue - 18, 95, 82), ink: hsl(hue, 30, 9), glint: hsl(hue, 100, 96), pale: hsl(hue - 18, 100, 88) };
  return svg(
    96,
    `<defs>
      <linearGradient id="g" x1="14" y1="10" x2="82" y2="86" gradientUnits="userSpaceOnUse">
        <stop offset="0" stop-color="${hsl(hue - 18, 92, 74)}"/><stop offset=".55" stop-color="${hsl(hue, 78, 58)}"/><stop offset="1" stop-color="${hsl(hue + 22, 62, 42)}"/>
      </linearGradient>
      <clipPath id="c"><path d="${sprite.body}"/></clipPath>
    </defs>
    <path d="${sprite.body}" fill="url(#g)"/>
    <g clip-path="url(#c)">
      <path d="M8 57Q48 72 88 53V90H8Z" fill="${hsl(hue + 22, 60, 30, 0.5)}"/>
      <ellipse cx="48" cy="16" rx="26" ry="12" fill="${tones.glint}" opacity=".24"/>
    </g>
    ${sprite.extra?.(tones) ?? ""}${sprite.features(tones)}`,
    px,
  );
}

const INK = "#1b1d24";
const SKIN = 'fill="#fff" fill-opacity="0.92"';
// the four flat faces, white on the bot's hue
export const FACES: Record<string, string> = {
  f1: `<rect x="7" y="11" width="26" height="19" rx="7" ${SKIN}/><circle cx="15" cy="20.5" r="2.6" fill="${INK}"/><circle cx="25" cy="20.5" r="2.6" fill="${INK}"/>
    <path d="M16 25.5q4 2.4 8 0" stroke="${INK}" stroke-width="1.8" fill="none" stroke-linecap="round"/>
    <path d="M20 11V6.5" stroke="#fff" stroke-width="2" stroke-linecap="round"/><circle cx="20" cy="5.5" r="2" fill="#fff"/>`,
  f2: `<circle cx="20" cy="21" r="13" ${SKIN}/><rect x="11.5" y="17" width="17" height="6" rx="3" fill="${INK}"/>
    <circle cx="16" cy="20" r="1.4" fill="#7bd88f"/><circle cx="24" cy="20" r="1.4" fill="#7bd88f"/>
    <path d="M17 28h6" stroke="${INK}" stroke-width="1.8" stroke-linecap="round"/>`,
  f3: `<path d="M8 16a12 12 0 0 1 24 0v8a8 8 0 0 1-8 8h-8a8 8 0 0 1-8-8z" ${SKIN}/>
    <path d="M13 20l3-2 3 2M21 20l3-2 3 2" stroke="${INK}" stroke-width="1.9" fill="none" stroke-linecap="round" stroke-linejoin="round"/>
    <circle cx="20" cy="26.5" r="1.8" fill="${INK}"/>`,
  f4: `<rect x="8" y="9" width="24" height="23" rx="5" ${SKIN}/><rect x="12.5" y="16" width="5" height="5" rx="1.2" fill="${INK}"/>
    <rect x="22.5" y="16" width="5" height="5" rx="1.2" fill="${INK}"/>
    <path d="M14 26h12" stroke="${INK}" stroke-width="1.8" stroke-dasharray="2 2"/>
    <path d="M5 18v6M35 18v6" stroke="#fff" stroke-width="2.4" stroke-linecap="round"/>`,
};

export const flatFaceSvg = (face: string, px: number) => svg(40, FACES[face] ?? FACES.f1, px);
export const svgUri = (markup: string) => `data:image/svg+xml,${encodeURIComponent(markup)}`;
