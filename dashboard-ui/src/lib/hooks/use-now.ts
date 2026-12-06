import { useEffect, useState } from "react";

/**
 * A shared 1-second clock. Live tables pass `now` to the duration helpers so
 * elapsed times advance between API polls instead of freezing at 15s.
 */
export function useNow(intervalMs = 1000): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), intervalMs);
    return () => clearInterval(t);
  }, [intervalMs]);
  return now;
}
