import { useCallback, useEffect, useRef, useState } from "react";

export function useTransientCopy(resetKey: unknown): {
  copyState: "idle" | "copied" | "failed";
  copyText: (text: string) => Promise<void>;
} {
  const [copyState, setCopyState] = useState<"idle" | "copied" | "failed">("idle");
  const timerRef = useRef<number | null>(null);
  const sessionRef = useRef(0);

  const clearTimer = useCallback(() => {
    if (timerRef.current !== null) {
      window.clearTimeout(timerRef.current);
      timerRef.current = null;
    }
  }, []);

  useEffect(() => {
    sessionRef.current += 1;
    clearTimer();
    setCopyState("idle");
    return () => {
      sessionRef.current += 1;
      clearTimer();
    };
  }, [clearTimer, resetKey]);

  const scheduleReset = (session: number) => {
    timerRef.current = window.setTimeout(() => {
      timerRef.current = null;
      if (session === sessionRef.current) setCopyState("idle");
    }, 1500);
  };

  const copyText = async (text: string) => {
    const session = sessionRef.current;
    try {
      await navigator.clipboard.writeText(text);
      if (session !== sessionRef.current) return;
      clearTimer();
      setCopyState("copied");
      scheduleReset(session);
    } catch {
      if (session !== sessionRef.current) return;
      clearTimer();
      setCopyState("failed");
      scheduleReset(session);
    }
  };

  return { copyState, copyText };
}
