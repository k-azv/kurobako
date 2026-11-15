import { useEffect, useRef } from "react";
import { applyPlaybackVolume, usePlaybackVolume } from "./playbackVolume";

export function useManagedMediaElement(
  url: string,
  active: boolean,
  target?: HTMLMediaElement | null,
) {
  const player = useRef<HTMLMediaElement | null>(null);
  const volumeState = usePlaybackVolume();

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

  useEffect(() => {
    const element = target === undefined ? player.current : target;
    if (!element) return;
    applyPlaybackVolume(element, volumeState);
  }, [url, active, target, volumeState]);

  return player;
}
