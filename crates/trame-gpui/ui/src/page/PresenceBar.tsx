// Copyright (c) 2026 Julien Brayere
// SPDX-License-Identifier: MIT

// Adapted from Trame app/web/src/page/{page-hooks.ts,PresenceBar.tsx} (licenses/trame-MIT.txt).
import { useEffect, useState } from "react";
import { getPresence, pingPresence, type Presence } from "../api";

const EMPTY_PRESENCE: Presence[] = [];

export function usePagePresence(pageId: string) {
  const [snapshot, setSnapshot] = useState<{ pageId: string; people: Presence[] }>();
  useEffect(() => {
    let active = true;
    let timer: ReturnType<typeof setTimeout>;
    async function beat() {
      try {
        await pingPresence(pageId);
        if (!active) return;
        const people = await getPresence(pageId);
        if (active && Array.isArray(people)) {
          setSnapshot((current) => {
            if (current?.pageId === pageId && JSON.stringify(current.people) === JSON.stringify(people)) return current;
            return { pageId, people };
          });
        }
      } catch {
        // The next heartbeat refreshes presence after a transient error.
      } finally {
        if (active) timer = setTimeout(beat, 8000);
      }
    }
    void beat();
    return () => {
      active = false;
      clearTimeout(timer);
    };
  }, [pageId]);
  return snapshot?.pageId === pageId ? snapshot.people : EMPTY_PRESENCE;
}

export function PresenceBar({ people }: { people: Presence[] }) {
  if (!people.length) return null;
  const unique = new Map<string, Presence>();
  for (const person of people) {
    const previous = unique.get(person.name);
    if (!previous || (previous.kind === "watcher" && person.kind === "viewer")) unique.set(person.name, person);
  }
  const sorted = [...unique.values()].sort((a, b) => Number(a.kind === "watcher") - Number(b.kind === "watcher"));
  return (
    <div id="page-presence" className="flex shrink-0 flex-row items-center">
      {sorted.map(({ id, kind, name, avatar }, index) => {
        const initial = name.charAt(0).toUpperCase() || "?";
        return (
          <div key={id} title={kind === "watcher" ? `${name} is watching` : name}
            className={`relative flex h-6 w-6 shrink-0 items-center justify-center rounded-full border-2 border-canvas bg-chipline ${index ? "-ml-1" : ""}`}>
            {avatar && /^(?:data:image\/|https?:\/\/)/i.test(avatar)
              ? <img src={avatar} alt={initial} className="h-5 w-5 rounded-full object-cover text-[10px]" />
              : <span className="text-[10px] font-semibold text-ink">{initial}</span>}
            {kind === "watcher" && <div className="absolute bottom-0 right-0 h-2 w-2 rounded-full border border-canvas bg-copper" />}
          </div>
        );
      })}
    </div>
  );
}
