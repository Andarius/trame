// Copyright (c) 2026 Julien Brayere
// SPDX-License-Identifier: MIT

import { ImagePlus, LoaderCircle, X } from "lucide-react";
import { useRef } from "react";
import type { HostRef } from "../reconciler";
import type { Draft, HeldImage } from "./prompt-draft";
import { IMAGE_TYPES, imageCount } from "./prompt-images";

export function ImageTiles({ images, reading, sending, onRemove }: {
  images: HeldImage[];
  reading: boolean;
  sending: Draft["sending"];
  onRemove: (key: number) => void;
}) {
  if (!images.length && !reading) return null;
  return (
    <div id="agent-images" className="flex flex-row flex-wrap items-center gap-2 pb-0.5 pr-1.5 pt-1.5">
      {images.map(({ key, name, thumb }, i) => (
        <div key={key} title={name} className="relative h-12 w-12 shrink-0">
          <img src={thumb} alt={name} className={`h-12 w-12 rounded-lg border border-chipline object-cover ${sending ? "opacity-50" : ""}`} />
          {!sending && (
            <button
              type="button"
              id={`agent-image-remove-${i}`}
              title={`remove ${name}`}
              aria-label={`Remove ${name}`}
              className="absolute -right-1.5 -top-1.5 flex h-[18px] w-[18px] items-center justify-center rounded-full border border-chipline bg-card text-ink-soft hover:border-blocked hover:text-blocked"
              onClick={() => onRemove(key)}
            >
              <X size={11} />
            </button>
          )}
        </div>
      ))}
      {reading && (
        <div title="reading the image…" className="flex h-12 w-12 shrink-0 items-center justify-center rounded-lg border border-chipline text-ink-faint">
          <LoaderCircle size={14} className="animate-spin" />
        </div>
      )}
      {sending && (
        <span title={sending === "soon" ? "Esc stops it: the message stays in the box" : undefined} className="font-sans text-[11.5px] text-ink-muted">
          {`sending ${imageCount(images.length)}…`}
        </span>
      )}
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
