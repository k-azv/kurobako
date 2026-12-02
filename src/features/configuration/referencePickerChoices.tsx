import { useMemo } from "react";
import { Library, LoaderCircle } from "@/components/ui/icons";
import { type AssetItem } from "@/mygo";
import { mediaKindLabel } from "@/features/media/mediaAssets";
import { MediaAssetVisual } from "@/features/media/MediaAssetVisual";
import { type ReferenceAssetChoice } from "./referenceChoices";
export type LibraryScopeFilter = "all" | "project" | "global";

export function LibraryChoices({
  items,
  scopeFilter,
  onScopeFilterChange,
  loading,
  acceptedKinds,
  kindError,
  choosing,
  onChoose,
}: {
  items: AssetItem[];
  scopeFilter: LibraryScopeFilter;
  onScopeFilterChange: (scope: LibraryScopeFilter) => void;
  loading: boolean;
  acceptedKinds: Set<string>;
  kindError: (kind: string) => string;
  choosing: boolean;
  onChoose: (item: AssetItem) => Promise<void>;
}): React.JSX.Element {
  const filteredItems = useMemo(
    () => (scopeFilter === "all" ? items : items.filter((item) => item.scope === scopeFilter)),
    [items, scopeFilter],
  );

  if (!acceptedKinds.size) {
    return (
      <PickerEmpty
        icon={<Library size={24} />}
        title="当前输入模式不支持媒体参考"
        detail="请切换输入模式后重试"
      />
    );
  }
  if (loading) {
    return (
      <PickerEmpty
        icon={<LoaderCircle className="spin" size={22} />}
        title="正在读取资源库"
        detail=""
      />
    );
  }
  if (!items.length) {
    return (
      <PickerEmpty
        icon={<Library size={24} />}
        title="资源库暂无兼容当前输入模式的媒体"
        detail=""
      />
    );
  }

  let body: React.ReactNode;
  if (filteredItems.length) {
    body = renderLibraryChoicesGrid({ filteredItems, kindError, choosing, onChoose });
  } else {
    body = (
      <PickerEmpty
        icon={<Library size={24} />}
        title={
          scopeFilter === "global"
            ? "全局资源库暂无兼容当前输入模式的媒体"
            : "项目资源库暂无兼容当前输入模式的媒体"
        }
        detail="可切换上方范围或从资源库导入"
      />
    );
  }

  return (
    <div className="reference-library-view">
      <div className="reference-library-toolbar">
        <div className="reference-library-scopes" role="group" aria-label="资源库范围">
          {(
            [
              ["all", "全部", "reference-library-scope-all"],
              ["project", "项目资源库", "reference-library-scope-project"],
              ["global", "全局资源库", "reference-library-scope-global"],
            ] as const
          ).map(([value, label, testID]) => (
            <button
              key={value}
              type="button"
              className={scopeFilter === value ? "is-active" : ""}
              aria-pressed={scopeFilter === value}
              data-testid={testID}
              onClick={() => onScopeFilterChange(value)}
            >
              {label}
            </button>
          ))}
        </div>
        <span className="reference-library-count">{filteredItems.length} 项</span>
      </div>
      {body}
    </div>
  );
}

export function AssetChoices({
  choices,
  loading,
  acceptedKinds,
  kindError,
  choosing,
  empty,
  onChoose,
}: {
  choices: ReferenceAssetChoice[];
  loading: boolean;
  acceptedKinds: Set<string>;
  kindError: (kind: string) => string;
  choosing: boolean;
  empty: string;
  onChoose: (choice: ReferenceAssetChoice) => Promise<boolean>;
}): React.JSX.Element {
  if (!acceptedKinds.size) {
    return (
      <PickerEmpty
        icon={<Library size={24} />}
        title="当前输入模式不支持媒体参考"
        detail="请切换输入模式后重试"
      />
    );
  }
  if (loading) {
    return (
      <PickerEmpty
        icon={<LoaderCircle className="spin" size={22} />}
        title="正在读取素材"
        detail=""
      />
    );
  }
  const compatibleChoices = choices.filter((choice) => acceptedKinds.has(choice.kind));
  if (!compatibleChoices.length) {
    return <PickerEmpty icon={<Library size={24} />} title={empty} detail="" />;
  }
  return (
    <div className="reference-picker-grid">
      {compatibleChoices.map((choice, index) => {
        const rejection = kindError(choice.kind);
        return (
          <button
            key={`${choice.id}-${index}`}
            type="button"
            className="reference-picker-item"
            data-testid={`reference-asset-${choice.id}`}
            data-blocked={rejection ? "true" : undefined}
            title={rejection || undefined}
            disabled={choosing}
            onClick={() => void onChoose(choice)}
          >
            <span className="reference-picker-visual">
              <MediaAssetVisual kind={choice.kind} media={choice.media} name={choice.name} />
            </span>
            <span className="reference-picker-copy">
              <strong>{choice.name || choice.id}</strong>
              <small className="reference-picker-kind">
                {rejection || mediaKindLabel(choice.kind)}
              </small>
            </span>
          </button>
        );
      })}
    </div>
  );
}

export function PickerEmpty({
  icon,
  title,
  detail,
}: {
  icon: React.ReactNode;
  title: string;
  detail: string;
}): React.JSX.Element {
  return (
    <div className="reference-picker-empty">
      <span>{icon}</span>
      <strong>{title}</strong>
      {detail ? <small>{detail}</small> : null}
    </div>
  );
}

interface RenderLibraryChoicesGridProps {
  filteredItems: AssetItem[];
  kindError: (kind: string) => string;
  choosing: boolean;
  onChoose: (item: AssetItem) => Promise<void>;
}

function renderLibraryChoicesGrid({
  filteredItems,
  kindError,
  choosing,
  onChoose,
}: RenderLibraryChoicesGridProps) {
  return (
    <div className="reference-picker-grid">
      {filteredItems.map((item) => {
        const rejection = kindError(item.kind);
        return (
          <button
            key={item.id}
            type="button"
            className="reference-picker-item"
            data-testid={`reference-library-item-${item.id}`}
            data-blocked={rejection ? "true" : undefined}
            title={rejection || undefined}
            disabled={choosing}
            onClick={() => void onChoose(item)}
          >
            <span className="reference-picker-visual">
              <MediaAssetVisual kind={item.kind} media={item.media} name={item.name} />
            </span>
            <span className="reference-picker-copy">
              <strong>{item.name}</strong>
              <span className="reference-picker-meta">
                <small className="reference-picker-scope">
                  {item.scope === "global" ? "全局" : "项目"}
                </small>
                <small className="reference-picker-kind">
                  {rejection || mediaKindLabel(item.kind)}
                </small>
              </span>
            </span>
          </button>
        );
      })}
    </div>
  );
}
