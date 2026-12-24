import type { MediaPreview, Node, ReferenceSlot } from "@/api/client";
import type {
  DesignSheetDraftItem,
  SaveDesignSheetSource,
} from "@/components/shared/workspaceContracts";
import { isMediaKind } from "@/lib/mediaAssets";

interface NodeMediaCandidate {
  id: string;
  type?: string;
  data: {
    name?: string;
    currentAssetID?: string;
    media?: MediaPreview | null;
  };
}

function mediaURLDedupeKey(media?: MediaPreview | null): string {
  const raw = media?.media_url?.trim();
  if (!raw) return "";
  try {
    const parsed = new URL(raw);
    return `url:${parsed.origin}${parsed.pathname}`;
  } catch {
    const stripped = raw.split(/[?#]/, 1)[0] ?? "";
    return stripped ? `url:${stripped}` : "";
  }
}

function appendUniqueItem(
  items: DesignSheetDraftItem[],
  seenKeys: Set<string>,
  item: DesignSheetDraftItem,
  dedupeKeys: readonly string[],
): void {
  const validKeys = dedupeKeys.filter(Boolean);
  if (validKeys.length === 0 || validKeys.some((key) => seenKeys.has(key))) return;
  for (const key of validKeys) {
    seenKeys.add(key);
  }
  items.push(item);
}

export function collectDesignSheetItemsFromNodes(
  nodes: readonly NodeMediaCandidate[],
): DesignSheetDraftItem[] {
  const items: DesignSheetDraftItem[] = [];
  const seen = new Set<string>();
  let seq = 0;
  for (const node of nodes) {
    if (!node.type || !isMediaKind(node.type)) continue;
    const assetID = node.data.currentAssetID ?? "";
    const media = node.data.media;
    if (!assetID || !media) continue;
    seq += 1;
    appendUniqueItem(
      items,
      seen,
      {
        key: `node-${seq}`,
        kind: node.type,
        name: media.name || node.data.name || "",
        media,
        source: { type: "project_asset", projectAssetID: assetID },
      },
      [`asset:${assetID}`, mediaURLDedupeKey(media)],
    );
  }
  return items;
}

export function collectDesignSheetItemsFromSlots(
  slots: readonly ReferenceSlot[],
  sources?: Record<string, Node>,
  slotKind?: (slot: ReferenceSlot) => string,
): DesignSheetDraftItem[] {
  const items: DesignSheetDraftItem[] = [];
  const seen = new Set<string>();
  let seq = 0;
  for (const slot of slots) {
    if (slot.kind === "design_sheet") {
      if (slot.design_sheet?.missing) continue;
      for (const sheetItem of slot.design_sheet?.items ?? []) {
        if (!isMediaKind(sheetItem.kind) || !sheetItem.blob_id) continue;
        seq += 1;
        appendUniqueItem(
          items,
          seen,
          {
            key: `sheet-${seq}`,
            kind: sheetItem.kind,
            name: sheetItem.name || sheetItem.media?.name || "",
            media: sheetItem.media ?? null,
            source: { type: "blob", blobID: sheetItem.blob_id },
          },
          [`blob:${sheetItem.blob_id}`, mediaURLDedupeKey(sheetItem.media)],
        );
      }
      continue;
    }

    const resolvedKind = slotKind ? slotKind(slot) : "";
    const sourceNode = slot.kind === "node_reference" ? sources?.[slot.source_node_id] : undefined;
    const assetID = slot.asset_id || sourceNode?.current_asset_id || "";
    const media = slot.media ?? sourceNode?.media ?? null;
    if (!assetID || !media) continue;
    const mime = media.mime_type ?? "";
    let kind: string = resolvedKind;
    if (!isMediaKind(kind)) {
      if (mime.startsWith("image/")) kind = "image";
      else if (mime.startsWith("video/")) kind = "video";
      else if (mime.startsWith("audio/")) kind = "audio";
      else kind = sourceNode?.type ?? "";
    }
    if (!isMediaKind(kind)) continue;
    seq += 1;
    appendUniqueItem(
      items,
      seen,
      {
        key: `slot-${seq}`,
        kind,
        name: media.name || sourceNode?.name || "",
        media,
        source: { type: "project_asset", projectAssetID: assetID },
      },
      [`asset:${assetID}`, mediaURLDedupeKey(media)],
    );
  }
  return items;
}

export function buildSaveDesignSheetSource(
  sourceKey: string,
  items: DesignSheetDraftItem[],
): SaveDesignSheetSource | null {
  return items.length > 0 ? { sourceKey, items } : null;
}
