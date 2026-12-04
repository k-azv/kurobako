import { Download, Info, LoaderCircle } from "@/components/ui/icons";

interface ViewerStageToolsProps {
  metadataAvailable: boolean;
  metadataOpen: boolean;
  exportBusy: boolean;
  onToggleMetadata: () => void;
  onExport: () => void;
}

export function ViewerStageTools({
  metadataAvailable,
  metadataOpen,
  exportBusy,
  onToggleMetadata,
  onExport,
}: ViewerStageToolsProps): React.JSX.Element {
  return (
    <div className="viewer-stage-tools">
      <button
        type="button"
        aria-label="另存为"
        title={exportBusy ? "正在保存" : "另存为"}
        aria-busy={exportBusy}
        disabled={exportBusy}
        onClick={onExport}
      >
        {exportBusy ? <LoaderCircle className="spin" size={14} /> : <Download size={14} />}
      </button>
      {metadataAvailable ? (
        <button
          type="button"
          aria-label="生成信息"
          title="生成信息"
          aria-pressed={metadataOpen}
          data-testid="viewer-metadata-toggle"
          onClick={onToggleMetadata}
        >
          <Info size={14} />
        </button>
      ) : null}
    </div>
  );
}
