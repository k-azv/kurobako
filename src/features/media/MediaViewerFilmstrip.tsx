import { useEffect, useRef, type ReactElement } from "react";
import type { NodeVersion } from "@/api/client";
import { MediaAssetVisual } from "@/components/shared/MediaAssetVisual";
import { useLocale } from "@/lib/i18n";

export interface MediaViewerFilmstripProps {
  readonly kind: "image" | "video";
  readonly versions: readonly NodeVersion[];
  readonly previewVersionID: string;
  readonly selectedVersionID: string;
  readonly onSelectPreview: (versionID: string) => void;
}

export function MediaViewerFilmstrip({
  kind,
  versions,
  previewVersionID,
  selectedVersionID,
  onSelectPreview,
}: MediaViewerFilmstripProps): ReactElement | null {
  const { messages } = useLocale();
  const activeButtonRef = useRef<HTMLButtonElement | null>(null);

  useEffect(() => {
    const button = activeButtonRef.current;
    if (button && typeof button.scrollIntoView === "function") {
      button.scrollIntoView({ block: "nearest", inline: "nearest" });
    }
  }, [previewVersionID]);

  if (versions.length < 2) return null;

  return (
    <div
      className="viewer-filmstrip"
      role="navigation"
      aria-label={messages.viewerFilmstripAriaLabel()}
      data-testid="viewer-filmstrip"
      data-viewer-control="true"
    >
      <div className="viewer-filmstrip-track">
        {versions.map((version) => {
          const media = version.media;
          if (!media?.media_url) return null;
          const active = version.id === previewVersionID;
          const selected = version.id === selectedVersionID;
          const badge = messages.sharedVersionBadge(version.version_number);
          return (
            <button
              key={version.id}
              ref={active ? activeButtonRef : undefined}
              type="button"
              className="viewer-filmstrip-item"
              data-testid={`viewer-filmstrip-item-${version.id}`}
              data-filmstrip-active={active ? "true" : "false"}
              data-selected={selected ? "true" : "false"}
              data-media-focus="outer"
              aria-current={active ? "true" : undefined}
              aria-label={selected ? `${badge} (${messages.viewerVersionSelectedBadge()})` : badge}
              onClick={() => onSelectPreview(version.id)}
            >
              <MediaAssetVisual
                kind={kind}
                media={media}
                name={media.name || badge}
                mode="thumbnail"
              />
              <span className="viewer-filmstrip-badge" aria-hidden="true">
                {badge}
              </span>
              {selected ? (
                <span
                  className="viewer-filmstrip-selected-dot"
                  data-testid={`viewer-filmstrip-selected-${version.id}`}
                  aria-hidden="true"
                />
              ) : null}
            </button>
          );
        })}
      </div>
    </div>
  );
}
