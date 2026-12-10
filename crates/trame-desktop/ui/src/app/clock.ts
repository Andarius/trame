import { useEffect, useState } from "react";

export function useRefreshAt(deadline: number) {
  const [revision, setRevision] = useState(0);
  // Re-arm when a capped timer fires before the deadline.
  useEffect(() => {
    if (!Number.isFinite(deadline)) return;
    const timer = setTimeout(() => setRevision((value) => value + 1), Math.max(0, deadline - Date.now()));
    return () => clearTimeout(timer);
  }, [deadline, revision]);
}
