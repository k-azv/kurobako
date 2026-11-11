import { useEffect, useRef } from "react";

export function useManagedMediaElement(url: string, active: boolean) {
  const player = useRef<HTMLMediaElement | null>(null);
  useEffect(() => {
    const element = player.current;
    if (!element || !active) return;
    element.src = url;
    element.load();
    return () => {
      element.pause();
      element.removeAttribute("src");
      element.load();
    };
  }, [url, active]);
  return player;
}
