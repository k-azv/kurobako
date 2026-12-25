import { useCallback, useEffect, useState } from "react";
import { ensureMediaOrigin } from "@/lib/mediaOrigin";

export interface AudioWaveformOriginState {
  readonly ready: boolean;
  readonly error: string | null;
  readonly retry: () => void;
}

export function useAudioWaveformOrigin(enabled: boolean): AudioWaveformOriginState {
  const [ready, setReady] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [retryToken, setRetryToken] = useState(0);

  useEffect(() => {
    if (!enabled) {
      setReady(false);
      setError(null);
      return;
    }
    let active = true;
    setReady(false);
    setError(null);
    void ensureMediaOrigin()
      .then(() => {
        if (active) {
          setReady(true);
          setError(null);
        }
      })
      .catch((cause) => {
        if (active) {
          setReady(false);
          setError(cause instanceof Error && cause.message ? cause.message : "");
        }
      });
    return () => {
      active = false;
    };
  }, [enabled, retryToken]);

  const retry = useCallback(() => {
    setRetryToken((current) => current + 1);
  }, []);

  return { ready, error, retry };
}
