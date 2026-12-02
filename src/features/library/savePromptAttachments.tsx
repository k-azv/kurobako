import type { AssetMetadataInput } from "@/mygo";
import type { Dispatch, SetStateAction } from "react";
import { CircleSlash2 } from "@/components/ui/icons";
import { MediaAssetVisual } from "@/features/media/MediaAssetVisual";
import { roleLabel } from "@/features/media/mediaAssets";
import { type MediaPreview } from "@/mygo";

export function isAvailableAttachment(input: {
  removed: boolean;
  input_asset_id: string;
  input_blob_id: string;
}): boolean {
  return Boolean(!input.removed && input.input_asset_id && input.input_blob_id);
}

interface RenderPromptAttachmentsProps {
  selected: Set<number>;
  imageInputs: AssetMetadataInput[];
  previews: Record<string, MediaPreview>;
  setSelected: Dispatch<SetStateAction<Set<number>>>;
  nonImageInputsCount: number;
}

export function renderPromptAttachments({
  selected,
  imageInputs,
  previews,
  setSelected,
  nonImageInputsCount,
}: RenderPromptAttachmentsProps): React.JSX.Element {
  return (
    <section className="save-prompt-section">
      <header>
        <span>参考图片</span>
        <small>{selected.size} 张已选</small>
      </header>
      {imageInputs.length ? (
        <div className="save-prompt-attachments">
          {imageInputs.map((input) => {
            const available = isAvailableAttachment(input);
            if (!available) {
              return (
                <div
                  key={input.slot_index}
                  className="save-prompt-attachment is-removed"
                  data-testid={`save-prompt-attachment-removed-${input.slot_index}`}
                  data-removed="true"
                >
                  <span className="save-prompt-attachment-visual">
                    <CircleSlash2 size={18} />
                  </span>
                  <span className="save-prompt-attachment-copy">
                    <strong>{input.name || "历史参考图片"}</strong>
                    <small>{roleLabel(input.role)} · 已移除（不可用）</small>
                  </span>
                  <input type="checkbox" disabled checked={false} />
                </div>
              );
            }
            return (
              <label
                key={input.slot_index}
                className="save-prompt-attachment"
                data-testid={`save-prompt-attachment-${input.slot_index}`}
              >
                <span className="save-prompt-attachment-visual">
                  <MediaAssetVisual
                    kind="image"
                    media={previews[input.input_asset_id]}
                    name={input.name}
                  />
                </span>
                <span className="save-prompt-attachment-copy">
                  <strong>{input.name || "参考图片"}</strong>
                  <small>{roleLabel(input.role)}</small>
                </span>
                <input
                  type="checkbox"
                  checked={selected.has(input.slot_index)}
                  onChange={(event) => {
                    setSelected((current) => {
                      const next = new Set(current);
                      if (event.target.checked) {
                        next.add(input.slot_index);
                      } else {
                        next.delete(input.slot_index);
                      }
                      return next;
                    });
                  }}
                />
              </label>
            );
          })}
        </div>
      ) : (
        <p className="save-prompt-empty">该成果没有直接参考图片</p>
      )}
      {nonImageInputsCount > 0 ? (
        <p className="save-prompt-note">仅保存勾选的参考图片，视频、音频与文本参考不随提示词保存</p>
      ) : null}
    </section>
  );
}
