import { useEffect, useState, useSyncExternalStore } from "react";
import { getPage, type PageDetail, type Session } from "../api";
import type { useBlockDoc } from "../page/useBlockDoc";
import { FRONTEND_PLUGINS } from "./index";
import { PluginSlot } from "./PluginSlot";

export function PageHeaders({ doc }: { doc: ReturnType<typeof useBlockDoc> }) {
  const { page } = useSyncExternalStore(doc.typing.subscribe, doc.latest);
  return page && FRONTEND_PLUGINS.map((p) => p.PageHeader &&
    <PluginSlot id={p.id} key={p.id}><p.PageHeader page={page} onDone={doc.reload} /></PluginSlot>);
}

export function CardBadges({ sessionId }: { sessionId: string }) {
  return FRONTEND_PLUGINS.map((p) => p.CardBadge &&
    <PluginSlot id={p.id} key={p.id}><p.CardBadge sessionId={sessionId} /></PluginSlot>);
}

export function CardFields({ session, specId }: { session: Session; specId: string | null }) {
  const fields = FRONTEND_PLUGINS.filter((p) => p.CardFields);
  const [spec, setSpec] = useState<PageDetail>();
  const fetchSpec = fields.length > 0 && specId;
  useEffect(() => {
    let active = true;
    if (fetchSpec) getPage(fetchSpec).then((page) => { if (active) setSpec(page); }).catch(() => {});
    return () => { active = false; };
  }, [fetchSpec, session.last_touched]);
  return fields.map(({ id, CardFields: Fields }) => Fields &&
    <PluginSlot id={id} key={id}><Fields session={session} specs={spec && spec.id === specId ? spec.content : []} /></PluginSlot>);
}

export function DatabaseSlots({ dbId, empty, onDone }: { dbId: string; empty?: boolean; onDone: () => void }) {
  return FRONTEND_PLUGINS.map((p) => {
    const View = empty ? p.DatabaseEmpty : p.DatabaseActions;
    return View && <PluginSlot id={p.id} key={p.id}><View dbId={dbId} onDone={onDone} /></PluginSlot>;
  });
}
