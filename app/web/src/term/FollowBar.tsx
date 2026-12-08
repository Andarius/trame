import { type FollowUp, openCount } from "./follow-ups";

// one notch per follow-up: done, under way, not started
export function FollowBar({ fu }: { fu: FollowUp[] }) {
  const tone = (f: FollowUp) =>
    f.state === "done" ? "bg-live" : f.state === "todo" ? "bg-ink-faint/35" : "bg-wait";
  return (
    <span aria-label={`${fu.length - openCount(fu)} of ${fu.length} done`} className="inline-flex items-center gap-[2px]">
      {fu.map((f, i) => <span key={i} className={`h-[5px] w-[7px] rounded-[1px] ${tone(f)}`} />)}
    </span>
  );
}
