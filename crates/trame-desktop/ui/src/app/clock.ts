import { useEffect, useState } from "react";
import { todayMark } from "../page/todo-marks";

export function useRefreshAt(deadline: number) {
  const [revision, setRevision] = useState(0);
  // Re-arm when a capped timer fires before the deadline.
  useEffect(() => {
    if (!Number.isFinite(deadline)) return;
    const timer = setTimeout(() => setRevision((value) => value + 1), Math.max(0, deadline - Date.now()));
    return () => clearTimeout(timer);
  }, [deadline, revision]);
}

/** Today as YYYY-MM-DD. It is polled: a timer set for midnight comes hours late after the machine slept. */
export function useToday(): string {
  const [today, setToday] = useState(() => todayMark());
  useEffect(() => {
    const timer = setInterval(() => setToday(todayMark()), 30_000);
    return () => clearInterval(timer);
  }, []);
  return today;
}
