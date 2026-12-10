import { useEffect, useState } from "react";
import {
  createShareLink, listShareLinks, listShares, listUsers, revokeShare, revokeShareLink, setShare,
  type PageLink, type PageShare, type UserInfo,
} from "../api";
import { IconButton, Modal, Select, primary, secondary } from "./modal-ui";

type Role = PageShare["role"];
const ROLES = [{ value: "editor", label: "Editor" }, { value: "viewer", label: "Viewer" }];

export function ShareModal({ pageId, onClose }: { pageId: string; onClose: () => void }) {
  const [users, setUsers] = useState<UserInfo[]>([]);
  const [shares, setShares] = useState<PageShare[]>([]);
  const [links, setLinks] = useState<PageLink[]>([]);
  const [linkBase, setLinkBase] = useState<string | null>(null);
  const [picked, setPicked] = useState("");
  const [role, setRole] = useState<Role>("editor");
  const [copied, setCopied] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [flash, setFlash] = useState<string | null>(null);
  const [revision, setRevision] = useState(0);

  useEffect(() => {
    let active = true;
    setLoading(true);
    Promise.all([listUsers(), listShares(pageId), listShareLinks(pageId)]).then(([people, grants, publicLinks]) => {
      if (!Array.isArray(people) || !Array.isArray(grants) || !Array.isArray(publicLinks.links)) throw new Error("Could not load page sharing");
      if (!active) return;
      setUsers(people);
      setShares(grants);
      setLinks(publicLinks.links);
      setLinkBase(publicLinks.base);
    }).catch((error) => {
      if (active) setError(String(error));
    }).finally(() => {
      if (active) setLoading(false);
    });
    return () => { active = false; };
  }, [pageId, revision]);

  async function mutate(action: () => Promise<void>) {
    if (busy || loading) return;
    setBusy(true);
    setError("");
    try {
      await action();
      setLoading(true);
      setRevision((value) => value + 1);
    } catch (error) {
      setError(String(error));
    } finally {
      setBusy(false);
    }
  }

  const guests = users.filter((user) => user.role === "guest" && !shares.some((share) => share.user_id === user.id));
  const locked = busy || loading;
  const grant = (id: string, role: Role) => mutate(async () => {
    const result = await setShare({ page_id: pageId, user_id: id, role });
    if (!result.id) throw new Error("Could not save guest access");
    setPicked("");
  });
  const revoke = (action: () => Promise<Response>) => mutate(async () => {
    const response = await action();
    if (!response.ok) throw new Error(`Could not revoke access (HTTP ${response.status})`);
  });
  useEffect(() => {
    if (!flash) return;
    const timer = setTimeout(() => setFlash(null), 2600);
    return () => clearTimeout(timer);
  }, [flash]);
  async function copy(id: string, url: string) {
    try {
      await navigator.clipboard.writeText(url);
      setCopied(id);
    } catch {
      setError("Could not copy the link to the clipboard.");
    }
  }

  return (
    <Modal id="share-dialog" width={480} busy={busy} onClose={onClose}>
      <span className="text-sm font-semibold text-ink">Share this page</span>
      <span className="text-xs text-ink-muted">Grants cover the page, its sub-pages and attached databases. Viewers read; editors can also write and comment.</span>
      {loading && <span className="text-xs text-ink-muted">Loading access…</span>}
      {shares.map((share) => (
        <div key={share.id} className="flex flex-row items-center gap-2">
          <span className="min-w-0 flex-1 truncate text-xs text-ink-soft">{share.name || share.user_id}</span>
          <Select value={share.role} options={ROLES} disabled={locked} onChange={(value) => void grant(share.user_id, value as Role)} />
          <IconButton tone="danger" title="Revoke guest access" disabled={locked} onClick={() => void revoke(() => revokeShare(share.id))}>×</IconButton>
        </div>
      ))}
      {guests.length ? (
        <div className="flex flex-row items-center gap-2">
          <Select id="share-guest" value={picked} className={`${secondary} min-w-0 flex-1`} disabled={locked} options={[
            { value: "", label: "Add a guest…" },
            ...guests.map((user) => ({ value: user.id, label: user.name || user.id })),
          ]} onChange={setPicked} />
          <Select value={role} options={ROLES} disabled={locked} onChange={(value) => setRole(value as Role)} />
          <button id="share-grant" type="button" className={primary} disabled={!picked || locked} onClick={() => void grant(picked, role)}>Share</button>
        </div>
      ) : !loading && !shares.length && !error && (
        <div className="flex flex-col gap-1 text-xs text-ink-muted">
          <span>No guests yet — invite one on the hub:</span>
          <span className="rounded bg-black/20 px-1.5 py-1 font-mono text-[10.5px]">docker exec trame-api bun /srv/hub/api/main.ts invite "Name" their-node-id</span>
        </div>
      )}
      <div className="flex flex-col gap-2 border-t border-line pt-3">
        <span className="text-xs font-semibold text-ink">Public link</span>
        <span className="text-xs text-ink-muted">Anyone with the link gets a read-only web view of this subtree — no account needed. Comments are never shown.</span>
        {links.map((link) => (
          <div key={link.id} className="flex flex-row items-center gap-2">
            <span className="min-w-0 flex-1 truncate text-xs text-ink-muted" title={link.url ?? undefined}>
              {link.url ?? `Link created ${new Date(link.updated_at).toLocaleDateString()}`}
            </span>
            {link.url && <button type="button" className={secondary} onClick={() => void copy(link.id, link.url!)}>{copied === link.id ? "Copied" : "Copy"}</button>}
            <IconButton id={`share-revoke-link-${link.id}`} tone="danger" title="Revoke public link" disabled={locked} onClick={() => void revoke(() => revokeShareLink(link.id))}>×</IconButton>
          </div>
        ))}
        <button id="share-create-link" type="button" className={`${secondary} self-start`} disabled={locked} onClick={() => {
          if (!linkBase) return setFlash("set linkBase in settings.json first");
          void mutate(async () => {
            const link = await createShareLink(pageId);
            if (!link.id || !link.url) throw new Error("Could not create a public URL");
            await copy(link.id, link.url);
            setFlash("Link copied ✓");
          });
        }}>{flash ?? "Create + copy link"}</button>
      </div>
      {error && <span className="text-xs text-blocked">{error}</span>}
      <div className="flex flex-row justify-end gap-2">
        {error && <button type="button" className={secondary} disabled={locked} onClick={() => { setError(""); setRevision((value) => value + 1); }}>Reload</button>}
        <button type="button" className={secondary} disabled={busy} onClick={onClose}>Close</button>
      </div>
    </Modal>
  );
}
