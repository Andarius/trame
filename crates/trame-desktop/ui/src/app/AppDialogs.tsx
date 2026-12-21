import { useEffect, useState } from "react";
import { createPage, createUdb, importPage, saveSession, type BoardData } from "../api";
import { ImportClaudeModal } from "../modals/ImportClaudeModal";
import { NewSessionModal, NewUdbModal } from "../modals/modals";
import { ShareModal } from "../modals/ShareModal";
import { Modal, secondary } from "../modals/modal-ui";
import { Palette } from "../screens/Palette";

export const dialogs = [
  "Command palette",
  "Find a terminal",
  "New session",
  "New database",
  "Import from Claude Code + Codex",
  "Share",
  "New page",
  "New project",
  "Import",
];

export function AppDialogs({
  name,
  board,
  view,
  project,
  refresh,
  onClose,
  onRoute,
  onOpen,
  onTerminal,
}: {
  name: string;
  board: BoardData;
  view: string;
  project: string | null;
  refresh: () => void;
  onClose: () => void;
  onRoute: (route: string) => void;
  onOpen: (id: string) => void;
  onTerminal: (id: string) => void;
}) {
  const [error, setError] = useState("");
  useEffect(() => {
    if (!["Import", "New project", "New page"].includes(name)) return;
    let active = true;
    async function run() {
      try {
        const result =
          name === "Import"
            ? await importPage()
            : await createPage({ kind: name === "New project" ? "project" : "page" });
        if (!active) return;
        if (!result.id && !("cancelled" in result && result.cancelled))
          throw new Error(("error" in result && result.error) || "Could not create page");
        refresh();
        onClose();
        if (result.id) onRoute("page:" + result.id);
      } catch (e) {
        if (active) setError(String(e));
      }
    }
    void run();
    return () => {
      active = false;
    };
  }, [name, onClose, onRoute, refresh]);
  switch (name) {
    case "New session":
      return (
        <NewSessionModal
          board={board}
          project={project}
          onClose={onClose}
          onCreate={async (payload) => {
            const result = await saveSession(payload);
            if (!result.ok) throw new Error(`Could not create session (HTTP ${result.status})`);
            onClose();
            refresh();
          }}
        />
      );
    case "New database":
      return (
        <NewUdbModal
          onClose={onClose}
          onCreate={async (name) => {
            const result = await createUdb(name);
            if (!result.id) throw new Error("Could not create database");
            onClose();
            refresh();
            onRoute("db:" + result.id);
          }}
        />
      );
    case "Import from Claude Code + Codex":
      return (
        <ImportClaudeModal
          board={board}
          onClose={onClose}
          onDone={() => {
            onClose();
            refresh();
          }}
        />
      );
    case "Share":
      return <ShareModal pageId={view.slice(5)} onClose={onClose} />;
    case "Command palette":
    case "Find a terminal":
      return <Palette terminals={name === "Find a terminal"} statuses={board.statuses} projects={board.projects} onClose={onClose} onOpen={onOpen}
        onRoute={onRoute} onTerminal={(id) => { onClose(); onTerminal(id); }} />;
    default:
      return error ? (
        <Modal width={380} onClose={onClose}>
          <span className="text-xs text-blocked">{error}</span>
          <button className={secondary} onClick={onClose}>
            Close
          </button>
        </Modal>
      ) : null;
  }
}
