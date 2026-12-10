import { useRef, useState } from "react";
import { Clipboard, ArrowDownToLine } from "lucide-react";
import type { HostRef } from "./reconciler";
import { Title, Button, button, panel, field } from "./gallery-shared";

export function Controls() {
  const [name, setName] = useState("");
  const [notes, setNotes] = useState("");
  const [status, setStatus] = useState("Ready");
  const input = useRef<HostRef>(null);
  return (
    <div className="flex flex-col gap-5">
      <Title title="Text controls">
        Edit a field, select text, or transfer it through the system clipboard.
      </Title>
      <div className="flex flex-row gap-5">
        <div className={`flex flex-1 flex-col gap-3 ${panel} rounded-xl border border-line p-5`}>
          <span className="text-sm font-semibold">Name</span>
          <input
            id="name"
            ref={input}
            autoFocus
            className={`${field} h-10`}
            value={name}
            placeholder="Enter a name"
            onChange={(e) => setName(e.target.value)}
            onFocus={() => setStatus("Editing name")}
            onBlur={() => setStatus("Ready")}
            onKeyDown={(e) => {
              if (e.key === "Enter") {
                e.preventDefault();
                input.current?.blur();
              }
            }}
            onCompositionStart={() => setStatus("Composing")}
            onCompositionEnd={() => setStatus("Editing name")}
          />
          <span className="text-sm font-semibold">Notes</span>
          <textarea
            id="notes"
            className={`${field} h-24`}
            placeholder="Write a few lines…"
            value={notes}
            onChange={(e) => setNotes(e.target.value)}
            onFocus={() => setStatus("Editing notes")}
          />
        </div>
        <div className="flex w-64 flex-col gap-3">
          <span className="text-sm font-semibold">Clipboard</span>
          <Button
            id="copy"
            onClick={async () => {
              await navigator.clipboard.writeText(name);
              setStatus("Copied name");
            }}
          >
            <Clipboard size={16} />
            Copy name
          </Button>
          <Button
            id="paste"
            onClick={async () => {
              setNotes(await navigator.clipboard.readText());
              setStatus("Pasted into notes");
            }}
          >
            <ArrowDownToLine size={16} />
            Paste into notes
          </Button>
          <button disabled className={`${button} disabled:opacity-50`}>
            Unavailable
          </button>
          <span id="form-status" className="text-xs text-ink-muted dark:text-slate-300">
            {status}
          </span>
        </div>
      </div>
    </div>
  );
}
