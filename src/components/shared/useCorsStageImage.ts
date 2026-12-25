import { useCallback, useEffect, useRef, useState } from "react";
import { ensureMediaOrigin } from "@/lib/mediaOrigin";

type CorsStageImageState =
  | { readonly status: "idle" }
  | { readonly status: "loading" }
  | {
      readonly status: "ready";
      readonly objectURL: string;
      readonly image: HTMLImageElement;
      readonly naturalWidth: number;
      readonly naturalHeight: number;
    }
  | { readonly status: "error" };

export interface UseCorsStageImageOptions {
  readonly open: boolean;
  readonly sourceURL: string;
  readonly onLoaded?: (size: { naturalWidth: number; naturalHeight: number }) => void;
}

export interface CorsStageImageResult {
  readonly state: CorsStageImageState;
  readonly retry: () => void;
}

export function useCorsStageImage({
  open,
  sourceURL,
  onLoaded,
}: UseCorsStageImageOptions): CorsStageImageResult {
  const [state, setState] = useState<CorsStageImageState>({ status: "idle" });
  const [retryToken, setRetryToken] = useState(0);
  const onLoadedRef = useRef(onLoaded);
  onLoadedRef.current = onLoaded;

  // 每次打开、切换源图或点击重试均重新登记媒体 Origin 后再发起 CORS fetch，防止强缓存污染 canvas 读取
  useEffect(() => {
    if (!open || !sourceURL) {
      setState({ status: "idle" });
      return undefined;
    }

    let cancelled = false;
    let objectURL: string | null = null;
    let decodedImage: HTMLImageElement | null = null;
    const controller = new AbortController();

    setState({ status: "loading" });

    const load = async () => {
      try {
        await ensureMediaOrigin();
        if (cancelled) return;

        const response = await fetch(sourceURL, {
          mode: "cors",
          signal: controller.signal,
        });
        if (!response.ok) {
          throw new Error(`HTTP ${response.status}`);
        }
        const blob = await response.blob();
        if (cancelled) return;
        if (blob.size === 0) {
          throw new Error("Empty image blob");
        }

        objectURL = URL.createObjectURL(blob);
        const img = new Image();
        decodedImage = img;
        await new Promise<void>((resolve, reject) => {
          img.onload = () => resolve();
          img.onerror = () => reject(new Error("Image decode failed"));
          img.src = objectURL as string;
        });
        if (cancelled) return;
        if (img.naturalWidth < 1 || img.naturalHeight < 1) {
          throw new Error("Invalid image dimensions");
        }

        setState({
          status: "ready",
          objectURL,
          image: img,
          naturalWidth: img.naturalWidth,
          naturalHeight: img.naturalHeight,
        });
        onLoadedRef.current?.({
          naturalWidth: img.naturalWidth,
          naturalHeight: img.naturalHeight,
        });
      } catch {
        if (objectURL) {
          URL.revokeObjectURL(objectURL);
          objectURL = null;
        }
        if (cancelled) return;
        setState({ status: "error" });
      }
    };

    void load();

    return () => {
      cancelled = true;
      controller.abort();
      if (decodedImage) {
        decodedImage.onload = null;
        decodedImage.onerror = null;
        decodedImage.src = "";
      }
      if (objectURL) {
        URL.revokeObjectURL(objectURL);
      }
    };
  }, [open, sourceURL, retryToken]);

  const retry = useCallback(() => {
    setRetryToken((current) => current + 1);
  }, []);

  return { state, retry };
}
