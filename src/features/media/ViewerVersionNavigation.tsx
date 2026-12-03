import { ArrowLeft, ArrowRight } from "@/components/ui/icons";
import type { NodeVersion } from "@/mygo";
import type { ReactElement } from "react";

interface ViewerVersionNavigationProps {
  current: NodeVersion | null;
  previous: NodeVersion | null;
  next: NodeVersion | null;
  count: number;
  selectedVersionID: string;
  onNavigate: (step: -1 | 1) => void;
}

export function ViewerVersionNavigation({
  current,
  previous,
  next,
  count,
  selectedVersionID,
  onNavigate,
}: ViewerVersionNavigationProps): ReactElement {
  return (
    <div className="viewer-version-navigation" role="group" aria-label="生成版本浏览">
      <button
        type="button"
        className="viewer-version-step"
        data-testid="viewer-version-previous"
        aria-label="上一版"
        title="上一版"
        disabled={!previous}
        onClick={() => onNavigate(-1)}
      >
        <ArrowLeft size={14} />
      </button>
      <span
        className="viewer-version-status"
        data-testid="viewer-version-status"
        role="status"
        aria-live="polite"
      >
        <b>{current ? `V${current.version_number}` : "历史版本"}</b>
        <span> / 共 {count} 版</span>
        {current?.id === selectedVersionID ? (
          <em data-testid="viewer-version-selected">当前选用</em>
        ) : null}
      </span>
      <button
        type="button"
        className="viewer-version-step"
        data-testid="viewer-version-next"
        aria-label="下一版"
        title="下一版"
        disabled={!next}
        onClick={() => onNavigate(1)}
      >
        <ArrowRight size={14} />
      </button>
    </div>
  );
}
