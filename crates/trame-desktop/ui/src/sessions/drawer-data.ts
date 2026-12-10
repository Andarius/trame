// Copyright (c) 2026 Julien Brayere
// SPDX-License-Identifier: MIT

import { useEffect, useState } from "react";
import {
  DUE_CHANGED, TAGS_CHANGED, getDue, getEvents, getPageEvents, getSessionLinks, listTags,
  subscribeApiChange, type DueTodo, type SessionEvent, type SessionLink, type Tag,
} from "../api";

type JournalEntry = SessionEvent & { session_id?: string; session_title?: string | null };
type DrawerData = {
  events: JournalEntry[] | null;
  links: SessionLink[];
  due: DueTodo[];
  tags: Tag[];
  errors: string[];
};

function expectList<T>(data: T[]) {
  if (!Array.isArray(data)) throw new Error("Expected a list");
  return data;
}

export function useDrawerData(id: string, specs: string | null, revision: number): DrawerData {
  const [data, setData] = useState<DrawerData>({ events: null, links: [], due: [], tags: [], errors: [] });

  useEffect(() => {
    let active = true;
    let timer: ReturnType<typeof setTimeout>;
    let running = false;
    let queued = false;
    const reload = async () => {
      if (running) {
        queued = true;
        return;
      }
      running = true;
      clearTimeout(timer);
      const [events, linked, links, due, tags] = await Promise.allSettled([
        getEvents(id).then(expectList),
        specs ? getPageEvents(specs).then(expectList) : Promise.resolve([]),
        getSessionLinks(id).then(expectList),
        getDue(),
        listTags().then(expectList),
      ]);
      if (!active) return;
      const errors = [
        events.status === "rejected" && "Activity",
        linked.status === "rejected" && "Spec activity",
        links.status === "rejected" && "Linked pages",
        due.status === "rejected" && "Due items",
        tags.status === "rejected" && "Tags",
      ].filter((label): label is string => !!label);
      setData((previous) => ({
        events: events.status === "fulfilled" ? [
          ...events.value,
          ...(linked.status === "fulfilled" ? linked.value.filter((e) => e.session_id !== id) : []),
        ].sort((a, b) => b.at.localeCompare(a.at)) : previous.events,
        links: links.status === "fulfilled" ? links.value : previous.links,
        due: due.status === "fulfilled" ? due.value.filter((item) => item.card_id === id || item.page_id === specs) : previous.due,
        tags: tags.status === "fulfilled" ? tags.value : previous.tags,
        errors,
      }));
      running = false;
      if (queued) {
        queued = false;
        void reload();
      } else {
        timer = setTimeout(reload, 5000);
      }
    };
    const cleanupDue = subscribeApiChange(DUE_CHANGED, reload);
    const cleanupTags = subscribeApiChange(TAGS_CHANGED, reload);
    void reload();
    return () => {
      active = false;
      clearTimeout(timer);
      cleanupDue();
      cleanupTags();
    };
  }, [id, specs, revision]);

  return data;
}
