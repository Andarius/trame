// Copyright (c) 2026 Julien Brayere
// SPDX-License-Identifier: MIT

import { Image as ImageIcon, ImagePlus, LoaderCircle, Maximize2, X } from "lucide-react";
import { type KeyboardEvent, type ReactNode, useEffect, useRef, useState } from "react";
import type { Picture } from "../api";
import { Modal } from "../modals/modal-ui";
import type { HostRef } from "../reconciler";
import type { Rect } from "../reconciler/services";
import { useScale } from "../settings/preferences";
import { Button, FOCUS_RING } from "../ui/ui";
import type { Draft, HeldImage } from "./prompt-draft";
import { dataUrl, fitIn, IMAGE_TYPES, imageCount, MAX_IMAGES, rowLayout } from "./prompt-images";

const pixels = ({ width, height }: { width: number; height: number }) => `${width}×${height}`;

/** An image's small picture, whole, in `width` by `height` at scale 1. */
function Small({ image, width, height, className = "" }: { image: Picture; width: number; height: number; className?: string }) {
  const scale = useScale();
  // a run on another machine sends its own: nothing is fetched for it
  if (!image.thumb.startsWith("data:image/")) return <ImageIcon size={height / 2} className="shrink-0 text-ink-faint" />;
  return <img src={image.thumb} alt="" className={`shrink-0 ${className}`} style={fitIn(image, width * scale, height * scale)} />;
}

/** The images of the message being written, one a row. `onRemove` gets what to focus next, when it was removed from the keyboard. */
export function ImageRows({ images, reading, sending, width, onName, onView, onRemove }: {
  images: HeldImage[];
  reading: boolean;
  sending: Draft["sending"];
  /** the box's, at scale 1 */
  width: number;
  onName: (n: number) => void;
  onView: (key: number) => void;
  onRemove: (key: number, next?: HostRef) => void;
}) {
  const rows = useRef(new Map<number, HostRef>());
  const cells = images.length + (reading ? 1 : 0);
  if (!cells) return null;
  const { columns, names, sizes } = rowLayout(cells, width);
  // the box's corners, which clip nothing
  const corner = (i: number) => `${i === 0 ? "rounded-tl-[11px]" : ""} ${i === columns - 1 ? "rounded-tr-[11px]" : ""}`;
  const row = "flex min-w-0 flex-row items-center gap-2 bg-well px-2 py-[5px]";
  // not on the row, whose background hides the lines' colour
  const faded = sending ? "opacity-50" : "";
  const action = "flex h-[22px] w-[22px] shrink-0 items-center justify-center rounded-[5px] border border-line bg-card text-ink-soft";
  const onKey = (e: KeyboardEvent, i: number) => {
    if (e.key === "Delete" || e.key === "Backspace") {
      onRemove(images[i].key, rows.current.get((images[i + 1] ?? images[i - 1])?.key));
    } else if (e.key === "Enter" && e.target === e.currentTarget) onView(images[i].key);
    else return;
    e.preventDefault();
  };
  return (
    <div id="agent-images" className="flex flex-col font-sans">
      <div className={`grid gap-px rounded-t-[11px] border-b border-line bg-line ${columns === 2 ? "grid-cols-2" : "grid-cols-1"}`}>
        {images.map((image, i) => (
          <div
            key={image.key}
            ref={(el: HostRef | null) => void (el ? rows.current.set(image.key, el) : rows.current.delete(image.key))}
            id={`agent-image-${i}`}
            title={`${image.name} · ${pixels(image)}`}
            tabIndex={sending ? undefined : 0}
            className={`${row} ${corner(i)} ${sending ? "" : `hover:bg-hover focus-visible:bg-hover ${FOCUS_RING}`}`}
            onKeyDown={sending ? undefined : (e) => onKey(e, i)}
          >
            <button
              type="button"
              id={`agent-image-name-${i}`}
              title={`write [image ${i + 1}] in the message`}
              disabled={!!sending}
              className={`${faded} shrink-0 rounded-[5px] border border-copper/45 px-[5px] py-px font-mono text-[11px] font-semibold text-copper hover:bg-copper hover:text-copper-ink ${FOCUS_RING}`}
              onClick={() => onName(i + 1)}
            >
              {`#${i + 1}`}
            </button>
            <div
              className={`${faded} flex h-8 w-10 shrink-0 items-center justify-center overflow-hidden rounded-[5px] border border-chipline bg-panel`}
              onClick={sending ? undefined : () => onView(image.key)}
            >
              <Small image={image} width={38} height={30} />
            </div>
            {names && (
              <div className={`${faded} flex min-w-0 flex-1 flex-row items-baseline gap-[7px]`}>
                <span className="min-w-0 truncate text-[12px] text-ink">{image.name}</span>
                {sizes && <span className="shrink-0 font-mono text-[11px] text-ink-faint">{pixels(image)}</span>}
              </div>
            )}
            {!sending && (
              <div className="ml-auto flex shrink-0 flex-row gap-0.5">
                {names && (
                  <button type="button" id={`agent-image-view-${i}`} title="view large (Enter)" aria-label={`View ${image.name} large`}
                    className={`${action} hover:border-chipline hover:text-ink ${FOCUS_RING}`} onClick={() => onView(image.key)}>
                    <Maximize2 size={11} />
                  </button>
                )}
                <button type="button" id={`agent-image-remove-${i}`} title="remove (Delete)" aria-label={`Remove ${image.name}`}
                  className={`${action} hover:border-blocked hover:text-blocked ${FOCUS_RING}`} onClick={() => onRemove(image.key)}>
                  <X size={12} />
                </button>
              </div>
            )}
          </div>
        ))}
        {reading && (
          <div className={`${row} ${corner(images.length)} h-[42px] text-[12px] text-ink-faint`}>
            <LoaderCircle size={14} className="animate-spin" />
            <span>reading the image…</span>
          </div>
        )}
        {columns === 2 && cells % 2 === 1 && <div className="bg-well" />}
      </div>
      {sending
        ? <Foot left={<span className="text-ink-muted">{`sending ${imageCount(images.length)}…`}</span>} right={sending === "soon" && "Esc stops it"} />
        : images.length > 1 && <Foot left="Click a number to name that image in your text" right={`${images.length}/${MAX_IMAGES}`} />}
    </div>
  );
}

const Foot = ({ left, right }: { left: ReactNode; right: ReactNode }) => (
  <div className="flex flex-row justify-between gap-2 px-2.5 pt-1 text-[11px] text-ink-faint">
    <span className="min-w-0 truncate">{left}</span>
    <span className="shrink-0">{right}</span>
  </div>
);

// what the dialog holds beside the picture, at scale 1
const HEADER = 50;
const PADDING = 40;

/** One image of the message as it will be sent, in a dialog; `at` is its place among `images`. */
export function ImageViewer({ images, at, onView, onRemove, onClose }: {
  images: HeldImage[];
  at: number;
  onView: (key: number) => void;
  /** absent while the message is on its way */
  onRemove?: () => void;
  onClose: () => void;
}) {
  const image = images[at];
  const scale = useScale();
  const [area, setArea] = useState<Rect | null>(null);
  const [drawn, setDrawn] = useState<{ blob: Blob; src: string } | null>(null);
  const close = useRef<HostRef>(null);
  // off the text box, whose Esc can stop the agent
  useEffect(() => close.current?.focus(), []);
  useEffect(() => {
    let live = true;
    void dataUrl(image.blob).then((src) => live && setDrawn({ blob: image.blob, src }));
    return () => void (live = false);
  }, [image.blob]);
  const step = (by: number) => images.length > 1 && onView(images[(at + by + images.length) % images.length].key);
  const width = area ? Math.min(1100 * scale, area.width * 0.95) - PADDING * scale : 0;
  const height = area ? Math.max(120, area.height * 0.94 - (HEADER + PADDING) * scale - 34) : 0;
  return (
    <Modal
      id="agent-image-viewer"
      tall
      width={1100}
      onViewport={setArea}
      onClose={onClose}
      onKey={({ key }) => {
        if (key === "ArrowLeft") step(-1);
        else if (key === "ArrowRight") step(1);
        else if (key === "Delete" || key === "Backspace") onRemove?.();
        else return false;
        return true;
      }}
      header={
        <>
          <span className="shrink-0 text-[12px] font-semibold text-copper">{`Image ${at + 1}`}</span>
          <span className="min-w-0 flex-1 truncate text-[12px] text-ink-muted" title={image.name}>{`${image.name} · ${pixels(image)}`}</span>
          {images.length > 1 && (
            <>
              <Button id="agent-viewer-prev" size="sm" title="the image before (←)" onClick={() => step(-1)}>← Prev</Button>
              <Button id="agent-viewer-next" size="sm" title="the next image (→)" onClick={() => step(1)}>Next →</Button>
            </>
          )}
          <Button id="agent-viewer-remove" size="sm" title="take it out of the message (Delete)" disabled={!onRemove}
            className="hover:border-blocked hover:text-blocked" onClick={onRemove}>Remove</Button>
          <Button ref={close} id="agent-viewer-close" size="sm" title="close (Esc)" onClick={onClose}>Close</Button>
        </>
      }
    >
      <div className="flex items-center justify-center rounded-lg bg-well" style={{ height }}>
        {area && drawn?.blob === image.blob && <img src={drawn.src} alt={image.name} style={fitIn(image, width, height)} />}
      </div>
    </Modal>
  );
}

/** The images of a sent message, under its text if it has one. */
export function SentImages({ pictures, ruled }: { pictures: Picture[]; ruled: boolean }) {
  return (
    <div className={`flex flex-col gap-[3px] ${ruled ? "mt-1 border-t border-line pt-1.5" : ""}`}>
      {pictures.map((picture, i) => (
        <div key={i} title={`${picture.name} · ${pixels(picture)}`} className="flex min-w-0 flex-row items-center gap-[7px] overflow-hidden text-[11.5px] text-ink-soft">
          <span className="shrink-0 font-mono text-[10.5px] font-semibold text-copper">{`#${i + 1}`}</span>
          <Small image={picture} width={72} height={24} className="rounded-[3px]" />
          <span className="min-w-0 truncate">{picture.name}</span>
          <span className="shrink-0 font-mono text-[10.5px] text-ink-faint">{pixels(picture)}</span>
        </div>
      ))}
    </div>
  );
}

export function AddImages({ disabled, onFiles }: { disabled: boolean; onFiles: (files: File[]) => void }) {
  const picker = useRef<HostRef>(null);
  return (
    <>
      <button
        type="button"
        id="agent-add-images"
        title="add images (or paste them)"
        aria-label="Add images"
        disabled={disabled}
        className="flex h-7 w-7 shrink-0 items-center justify-center rounded-lg text-ink-soft hover:bg-hover hover:text-ink disabled:opacity-30"
        onClick={() => picker.current?.click()}
      >
        <ImagePlus size={15} />
      </button>
      <input ref={picker} type="file" multiple accept={IMAGE_TYPES.join(",")} className="hidden"
        onChange={(e) => (onFiles([...e.target.files ?? []]), (e.target.value = ""))} />
    </>
  );
}
