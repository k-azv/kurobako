import { describe, expect, test } from "bun:test";
import {
  createLocalMediaJobEventHub,
  subscribeLocalMediaJobEvents,
  type LocalMediaJobEventHub,
  type LocalMediaJobEventSource,
} from "@/api/events";
import { encodeAppError, formatErrorCode } from "@/lib/errorMessages";
import { derivationInputRoleLabel } from "@/lib/catalogLabels";
import { resetLocaleForTest, setLocaleForTest } from "@/lib/i18n";
import { formatLocalMediaCompletedNotice, localMediaOperationLabel } from "@/lib/localMediaJobs";
import type { JobSummary } from "@/mygo";

function makeSummary(id: string, overrides: Partial<JobSummary> = {}): JobSummary {
  return {
    id,
    project_id: "proj-1",
    operation: "video_trim",
    status: "running",
    progress: 0.4,
    source_node_id: "node-1",
    source_node_name: "Shot 1",
    source_node_kind: "video",
    source_asset_id: "asset-1",
    created_at: 1000,
    updated_at: 1500,
    ...overrides,
  };
}

describe("localMediaJobEvent event bridge", () => {
  test("hub shares one upstream subscription, switches on runtime change, and releases when empty", () => {
    let runtimeKey = "runtime-a";
    const sourceListeners = new Set<(payload: JobSummary) => void>();
    let sourceSubscriptions = 0;
    let sourceReleases = 0;
    const source: LocalMediaJobEventSource = (listener) => {
      sourceSubscriptions += 1;
      sourceListeners.add(listener);
      return () => {
        sourceReleases += 1;
        sourceListeners.delete(listener);
      };
    };
    const hub: LocalMediaJobEventHub = createLocalMediaJobEventHub(
      (listener) => {
        const key = runtimeKey;
        return source((payload) => {
          listener(key === "runtime-a" ? payload : { ...payload, id: "job-runtime-b" });
        });
      },
      () => runtimeKey,
    );

    const firstReceived: string[] = [];
    const secondReceived: string[] = [];
    const unsub1 = hub.subscribe((payload) => firstReceived.push(payload.id));
    const unsub2 = hub.subscribe((payload) => secondReceived.push(payload.id));
    expect(sourceSubscriptions).toBe(1);
    for (const listener of sourceListeners) listener(makeSummary("job-1"));
    expect(firstReceived).toEqual(["job-1"]);
    expect(secondReceived).toEqual(["job-1"]);

    unsub1();
    unsub1();
    expect(sourceReleases).toBe(0);
    unsub2();
    expect(sourceReleases).toBe(1);

    runtimeKey = "runtime-b";
    const thirdReceived: string[] = [];
    const unsub3 = hub.subscribe((payload) => thirdReceived.push(payload.id));
    for (const listener of sourceListeners) listener(makeSummary("job-2"));
    unsub3();
    expect(sourceSubscriptions).toBe(2);
    expect(thirdReceived).toEqual(["job-runtime-b"]);
  });

  test("subscribeLocalMediaJobEvents binds and unsubscribes on the active mygo runtime", () => {
    const listeners = new Map<string, Set<(payload: unknown) => void>>();
    const globals = globalThis as Record<string, unknown>;
    const previous = globals.mygo;
    globals.mygo = {
      on: (name: string, listener: (payload: unknown) => void) => {
        const bucket = listeners.get(name) ?? new Set<(payload: unknown) => void>();
        bucket.add(listener);
        listeners.set(name, bucket);
        return () => {
          bucket.delete(listener);
        };
      },
    };
    try {
      const received: JobSummary[] = [];
      const unsubscribe = subscribeLocalMediaJobEvents((payload) => received.push(payload));
      expect(listeners.get("localMediaJobEvent")?.size).toBe(1);
      for (const listener of listeners.get("localMediaJobEvent") ?? []) {
        listener(makeSummary("job-1"));
      }
      unsubscribe();
      expect(listeners.get("localMediaJobEvent")?.size).toBe(0);
      expect(received).toEqual([makeSummary("job-1")]);
    } finally {
      if (previous === undefined) Reflect.deleteProperty(globals, "mygo");
      else globals.mygo = previous;
    }
  });

  test("resolves localized video_mux_audio operation label and completion notice", () => {
    try {
      setLocaleForTest("en");
      expect(localMediaOperationLabel("video_mux_audio")).toBe("Mux Audio");
      expect(formatLocalMediaCompletedNotice("video_mux_audio", "Shot 1")).toContain("Mux Audio");
      setLocaleForTest("zh-Hans");
      expect(localMediaOperationLabel("video_mux_audio")).toBe("合入音轨");
      expect(formatLocalMediaCompletedNotice("video_mux_audio", "Shot 1")).toContain("合入音轨");
    } finally {
      resetLocaleForTest();
    }
  });

  test("resolves localized video_overlay_text operation label and completion notice", () => {
    try {
      setLocaleForTest("en");
      expect(localMediaOperationLabel("video_overlay_text")).toBe("Titles & Subtitles");
      expect(formatLocalMediaCompletedNotice("video_overlay_text", "Shot 1")).toContain(
        "Titles & Subtitles",
      );
      setLocaleForTest("zh-Hans");
      expect(localMediaOperationLabel("video_overlay_text")).toBe("标题与字幕");
      expect(formatLocalMediaCompletedNotice("video_overlay_text", "Shot 1")).toContain(
        "标题与字幕",
      );
    } finally {
      resetLocaleForTest();
    }
  });

  test("resolves localized video_overlay_watermark operation, error code, and watermark role", () => {
    try {
      setLocaleForTest("en");
      expect(localMediaOperationLabel("video_overlay_watermark")).toBe("Image Watermark");
      expect(formatLocalMediaCompletedNotice("video_overlay_watermark", "Shot 1")).toContain(
        "Image Watermark",
      );
      expect(formatErrorCode("video_watermark_invalid_params")).toBe(
        "Invalid watermark settings. Check the selected image, position, size, and opacity",
      );
      expect(encodeAppError("video_watermark_invalid_params")).toContain(
        "video_watermark_invalid_params",
      );
      expect(derivationInputRoleLabel("watermark", "image")).toBe("Watermark image");

      setLocaleForTest("zh-Hans");
      expect(localMediaOperationLabel("video_overlay_watermark")).toBe("图片水印");
      expect(formatLocalMediaCompletedNotice("video_overlay_watermark", "Shot 1")).toContain(
        "图片水印",
      );
      expect(formatErrorCode("video_watermark_invalid_params")).toBe(
        "水印参数无效，请检查所选图片、位置、大小与不透明度",
      );
      expect(derivationInputRoleLabel("watermark", "image")).toBe("水印图片");
    } finally {
      resetLocaleForTest();
    }
  });
});
