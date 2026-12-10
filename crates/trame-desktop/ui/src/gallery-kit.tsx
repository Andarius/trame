import { useRef, useState } from "react";
import { HueSlider } from "./agents/bot-ui";
import { Popover } from "./modals/modal-ui";
import { TextInput } from "./plugins/web-api-controls";
import { Plus, Trash2 } from "lucide-react";
import { Select } from "./plugins/web-api-overlays";
import type { HostRef } from "./reconciler";
import { resizeImage, type Rect } from "./reconciler/services";
import { ActionMenu, type ActionItem } from "./ui/ActionMenu";
import {
  AgentViewIcon, CardIcon, ChecklistIcon, CloseIcon, DeviceIcon, ForkIcon, LinkIcon, MoonIcon, PlayIcon, RunsIcon, StopIcon,
} from "./ui/icons";
import { Button, CountBadge, IconButton, MENU_LABEL, Pill, SegToggle } from "./ui/ui";

const Label = ({ children }: { children: string }) => <span className={MENU_LABEL}>{children.toUpperCase()}</span>;
const Row = ({ children }: { children: React.ReactNode }) => <div className="flex flex-row flex-wrap items-center gap-2">{children}</div>;

const ITEMS: ActionItem[] = [
  { id: "view", label: "Agent view", icon: <AgentViewIcon />, combo: { key: "v", label: "V" }, run: () => {}, group: 0 },
  { id: "fork", label: "Fork", icon: <ForkIcon />, combo: { key: "f", label: "F" }, run: () => {}, group: 0 },
  { id: "link", label: "Link to card", icon: <LinkIcon />, group: 0, pill: { text: "no card", tone: "wait" } },
  { id: "sleep", label: "Put to sleep", icon: <MoonIcon />, run: () => {}, saves: "−412 MB", group: 1 },
  { id: "resume", label: "Resume", icon: <PlayIcon />, run: () => {}, tone: "resume", group: 1 },
  { id: "stop", label: "Stop", icon: <StopIcon />, run: () => {}, tone: "stop", group: 1 },
  { id: "close", label: "Close", icon: <CloseIcon />, run: () => {}, tone: "danger", group: 2 },
];

export function Kit() {
  const [tab, setTab] = useState("board");
  const [group, setGroup] = useState("status");
  const [pick, setPick] = useState("a");
  const [hue, setHue] = useState(200);
  const [secret, setSecret] = useState("hunter2");
  const [picked, setPicked] = useState("no file");
  const [anchor, setAnchor] = useState<Rect | null>(null);
  const opener = useRef<HostRef>(null);
  const file = useRef<HostRef>(null);
  return (
    <div className="flex h-full flex-row gap-6 overflow-y-auto">
      <div className="flex w-[430px] shrink-0 flex-col gap-2.5">
        <Label>Button variants</Label>
        <Row>
          <Button variant="primary">Primary</Button>
          <Button>Outline</Button>
          <Button variant="chip">Chip</Button>
          <Button variant="ghost">Ghost</Button>
          <Button variant="danger">Danger</Button>
          <Button variant="link">Link</Button>
          <Button disabled>Disabled</Button>
        </Row>
        <Label>Sizes sm 24, md 28, lg 32, with icons</Label>
        <Row>
          <Button variant="primary" size="sm"><Plus size={12} />New</Button>
          <Button variant="primary"><Plus size={13} />New</Button>
          <Button variant="primary" size="lg">New<Plus size={14} /></Button>
          <Button size="sm">Cancel</Button>
          <Button>Cancel</Button>
          <Button size="lg">Cancel</Button>
        </Row>
        <Label>Icon buttons</Label>
        <Row>
          <IconButton className="flex h-7 w-7 items-center justify-center"><Plus size={14} /></IconButton>
          <IconButton tone="close" className="flex h-7 w-7 items-center justify-center"><CloseIcon /></IconButton>
          <IconButton tone="danger" className="flex h-7 w-7 items-center justify-center"><Trash2 size={14} /></IconButton>
          <div className="relative flex h-9 w-9 items-center justify-center rounded-lg bg-sidebar">
            <RunsIcon size={16} />
            <CountBadge n={3} />
          </div>
          <CardIcon size={16} />
          <ChecklistIcon size={16} />
          <DeviceIcon kind="laptop" size={16} />
          <DeviceIcon kind="server" size={16} />
          <DeviceIcon size={16} />
        </Row>
        <Label>Segmented control</Label>
        <SegToggle options={[{ value: "board", label: "Board" }, { value: "list", label: "List" }, { value: "tl", label: "Timeline" }]} value={tab} onChange={setTab} />
        <SegToggle size="md" options={[{ value: "status", label: "Status" }, { value: "project", label: "Project" }]} value={group} onChange={setGroup} />
        <SegToggle fill size="md" options={[{ value: "status", label: "Status" }, { value: "project", label: "Project" }, { value: "none", label: "None" }]} value={group} onChange={setGroup} />
      </div>
      <div className="flex w-[300px] shrink-0 flex-col gap-2">
        <Label>Form controls</Label>
        <TextInput id="kit-password" type="password" value={secret} onChange={(e) => setSecret(e.target.value)} />
        <div className="flex shrink-0 flex-row items-center gap-2">
          <div id="kit-range" className="min-w-0 flex-1"><HueSlider value={hue} onChange={setHue} /></div>
          <span className="w-7 text-right text-xs tabular-nums text-ink-muted">{hue}</span>
        </div>
        <div className="h-3 shrink-0 rounded-full bg-gradient-to-r from-copper via-wait to-live" />
        <div className="h-6 shrink-0 rounded-md border border-line" style={{ background: `linear-gradient(180deg, hsl(${hue} 60% 50% / 0.4), transparent 75%)` }} />
        <div className="w-[140px] shrink-0 truncate rounded bg-well px-2 py-1 text-xs text-ink-soft">truncate draws its ellipsis past the box</div>
        <Row>
          <Button id="kit-upload" size="sm" onClick={() => file.current?.click()}>Upload…</Button>
          <span id="kit-picked" className="min-w-0 flex-1 text-xs text-ink-muted">{picked}</span>
          <input ref={file} type="file" accept="image/png" className="hidden" onChange={(e) => {
            const f = e.target.files?.[0];
            if (!f) return;
            // the host's canvas stand-in, as fitBotImage uses it
            void resizeImage(f, { maxSide: 64, type: "image/jpeg" })
              .then((small) => setPicked(`${f.name} ${f.size} B → ${small.type} ${small.size} B`), (err) => setPicked(String(err)));
          }} />
          <button ref={opener} id="kit-popover" type="button" className="rounded-md border border-line px-2 py-1 text-xs text-ink-soft"
            onClick={() => setAnchor(anchor ? null : opener.current?.getBoundingClientRect() ?? null)}>Popover</button>
        </Row>
        <div id="kit-strip" className="flex shrink-0 flex-row gap-1 overflow-x-auto"
          onWheel={(e) => { if (e.deltaX === 0) e.currentTarget.scrollLeft += e.deltaY; }} onScroll={() => {}}>
          {Array.from({ length: 14 }, (_, i) => <Pill key={i}>tab {i + 1}</Pill>)}
        </div>
        {anchor && (
          <Popover anchor={anchor} onClose={() => setAnchor(null)} focusOnOpen>
            <TextInput placeholder="focused on open" />
          </Popover>
        )}
        <Label>Action menu</Label>
        <div className="flex flex-col rounded-lg border border-chipline bg-panel-modal p-1.5 shadow-2xl shadow-black/60">
          <ActionMenu keys={false} done={() => {}} head={{ dot: "bg-live", label: "Working", meta: "412 MB", metaGood: true }} items={ITEMS} />
        </div>
        <Label>Pills</Label>
        <Row>
          <Pill>plain</Pill>
          <Pill tone="copper" fill>copper</Pill>
          <Pill tone="live" fill>live</Pill>
          <Pill tone="wait">wait</Pill>
          <Pill tone="bad" fill>bad</Pill>
        </Row>
        <Label>Select</Label>
        <div className="w-[200px]">
          <Select value={pick} onChange={setPick} options={[{ value: "a", label: "Alpha" }, { value: "b", label: "Beta" }]} />
        </div>
      </div>
    </div>
  );
}
