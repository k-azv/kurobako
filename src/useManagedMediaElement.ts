import { useEffect, useRef } from "react";

export function useManagedMediaElement(
  url: string,
  active: boolean,
  target?: HTMLMediaElement | null,
) {
  const player = useRef<HTMLMediaElement | null>(null);
  useEffect(() => {
    const element = target === undefined ? player.current : target;
    if (!element || !active) return;
    element.src = url;
    element.load();
    return () => {
      element.pause();
      element.removeAttribute("src");
      element.load();
    };
  }, [url, active, target]);
  return player;
}
