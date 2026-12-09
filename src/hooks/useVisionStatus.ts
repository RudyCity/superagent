import { useEffect, useState } from "react";
import { checkVisionServerHealth } from "../core/tools/chromeVisionTools.js";

export function useVisionStatus(pollIntervalMs = 5000): boolean {
  const [isActive, setIsActive] = useState<boolean>(false);

  useEffect(() => {
    let mounted = true;
    // A slow vision daemon must not let health probes stack up: skip a tick
    // while the previous probe is still waiting on the socket.
    let inFlight = false;
    const check = async () => {
      if (inFlight) return;
      inFlight = true;
      try {
        const healthy = await checkVisionServerHealth();
        if (mounted) setIsActive(Boolean(healthy));
      } catch {
        if (mounted) setIsActive(false);
      } finally {
        inFlight = false;
      }
    };

    check();
    const interval = setInterval(check, pollIntervalMs);
    return () => {
      mounted = false;
      clearInterval(interval);
    };
  }, [pollIntervalMs]);

  return isActive;
}
