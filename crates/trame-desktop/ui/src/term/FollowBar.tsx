// Adapted from Trame app/web/src/term/FollowBar.tsx at v0.38.0 (licenses/trame-MIT.txt).
import { type FollowUp, openCount } from "./follow-ups";

// one notch per follow-up: done, under way, not started
export function FollowBar({ fu }: { fu: FollowUp[] }) {
  const tone = (f: FollowUp) =>
    f.state === "done" ? "bg-live" : f.state === "todo" ? "bg-ink-faint/35" : "bg-wait";
  return (
    <span aria-label={`${fu.length - openCount(fu)} of ${fu.length} done`} className="flex flex-row items-center gap-[2px]">
      {fu.map((f, i) => <span key={i} className={`h-[5px] w-[7px] rounded-[1px] ${tone(f)}`} />)}
    </span>
  );
}
