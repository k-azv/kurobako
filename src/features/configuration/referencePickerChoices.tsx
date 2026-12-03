import { useId, useMemo } from "react";
import { Library, LoaderCircle, Search, XIcon } from "@/components/ui/icons";
import { type AssetItem } from "@/mygo";
import { mediaKindLabel } from "@/features/media/mediaAssets";
import { MediaAssetVisual } from "@/features/media/MediaAssetVisual";
import { translateLibraryError } from "@/lib/errorMessages";
import {
  filterReferenceChoices,
  matchesReferenceQuery,
  type ReferenceAssetChoice,
} from "./referenceChoices";
import {
  referenceRoleSummary,
  type ReferenceKindAdmission,
  type ReferenceRoleSlot,
} from "./referenceAdmission";

export type LibraryScopeFilter = "all" | "project" | "global";

export function referencePickerErrorMessage(error: unknown): string {
  return translateLibraryError(error, "读取参考素材失败");
}

export function ReferenceSearch({
  query,
  onChange,
  onClear,
}: {
  query: string;
  onChange: (value: string) => void;
  onClear: () => void;
}): React.JSX.Element {
  const inputID = useId();
  return (
    <div className="reference-picker-search" role="search">
      <label className="sr-only" htmlFor={inputID}>
        搜索参考素材
      </label>
      <Search size={15} aria-hidden="true" />
      <input
        id={inputID}
        data-testid="reference-search-input"
        type="search"
        value={query}
        placeholder="按名称搜索"
        autoComplete="off"
        spellCheck={false}
        onChange={(event) => onChange(event.target.value)}
      />
      {query ? (
        <button
          className="reference-picker-search-clear"
          type="button"
          data-testid="reference-search-clear"
          aria-label="清空搜索"
          title="清空搜索"
          onClick={onClear}
        >
          <XIcon size={14} />
        </button>
      ) : null}
    </div>
  );
}

export function ReferenceContextSummary({
  targetNodeName,
  modeLabel,
  kinds,
  roleSlots,
  reservedTotal,
}: {
  targetNodeName: string;
  modeLabel: string;
  kinds: readonly ReferenceKindAdmission[];
  roleSlots: readonly ReferenceRoleSlot[];
  reservedTotal: number;
}): React.JSX.Element {
  const ready = kinds[0]?.ready === true;
  const accepted = kinds.filter((kind) => kind.accepted);
  const roleSummary = referenceRoleSummary(roleSlots);
  let quotaContent: React.ReactNode;
  if (!ready) {
    quotaContent = <span className="reference-picker-quota-note">参考配额尚未就绪</span>;
  } else if (accepted.length) {
    quotaContent = accepted.map((kind) => <ReferenceQuotaChip key={kind.kind} state={kind} />);
  } else {
    quotaContent = <span className="reference-picker-quota-note">当前输入模式不支持媒体参考</span>;
  }
  return (
    <div
      className="reference-picker-context"
      data-testid="reference-picker-context"
      role="group"
      aria-label="参考上下文"
    >
      <p className="reference-picker-target">
        <span>目标节点</span>
        <strong>{targetNodeName || "未命名节点"}</strong>
        <span className="reference-picker-context-divider" aria-hidden="true" />
        <span>输入模式</span>
        <strong>{modeLabel || "未选择"}</strong>
      </p>
      <div className="reference-picker-quota-row">
        {quotaContent}
        {reservedTotal > 0 ? (
          <span className="reference-picker-reserved" data-testid="reference-reserved-count">
            {reservedTotal} 个参考正在提交
          </span>
        ) : null}
      </div>
      {roleSummary ? (
        <p className="reference-picker-role-summary" data-testid="reference-role-summary">
          {roleSummary}
        </p>
      ) : null}
    </div>
  );
}

export function supportedMediaText(kinds: readonly ReferenceKindAdmission[]): string {
  const accepted = kinds.filter((kind) => kind.accepted);
  const addable = kinds.filter((kind) => kind.canAdd);
  if (!accepted.length) return "当前输入模式不支持媒体参考";
  if (!addable.length) return "当前输入模式的参考配额已满";
  const labels = addable.map((kind) => mediaKindLabel(kind.kind));
  if (addable.length < accepted.length) return `仍可添加${labels.join("、")}`;
  if (labels.length === 1) return `支持${labels[0]}`;
  return `支持${labels.slice(0, -1).join("、")}与${labels[labels.length - 1]}`;
}

function ReferenceQuotaChip({ state }: { state: ReferenceKindAdmission }): React.JSX.Element {
  let value: React.ReactNode;
  if (state.status === "no-role") {
    value = <span>无可用角色</span>;
  } else if (!state.hasLimit) {
    value = <span>不限</span>;
  } else if (state.remaining === 0) {
    value = <span>已满</span>;
  } else {
    value = (
      <span>
        剩余 <b>{state.remaining}</b>
      </span>
    );
  }
  return (
    <span
      className="reference-picker-quota"
      data-testid={`reference-quota-${state.kind}`}
      data-state={state.status}
      title={`${mediaKindLabel(state.kind)}参考：已用 ${state.used + state.reserved}${
        state.hasLimit ? `，上限 ${state.limit}` : "，不限"
      }`}
    >
      <span>{mediaKindLabel(state.kind)}</span>
      {value}
    </span>
  );
}

export function LibraryChoices({
  items,
  scopeFilter,
  onScopeFilterChange,
  loading,
  query,
  rejectionForKind,
  choosing,
  canSwitchLocal,
  onClearFilter,
  onSwitchLocal,
  onChoose,
}: {
  items: AssetItem[];
  scopeFilter: LibraryScopeFilter;
  onScopeFilterChange: (scope: LibraryScopeFilter) => void;
  loading: boolean;
  query: string;
  rejectionForKind: (kind: string) => string;
  choosing: boolean;
  canSwitchLocal: boolean;
  onClearFilter: () => void;
  onSwitchLocal: () => void;
  onChoose: (item: AssetItem) => Promise<void>;
}): React.JSX.Element {
  const filteredItems = useMemo(
    () =>
      items
        .filter((item) => scopeFilter === "all" || item.scope === scopeFilter)
        .filter((item) => matchesReferenceQuery(item.name, query)),
    [items, query, scopeFilter],
  );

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
    return <PickerEmpty icon={<Library size={24} />} title="资源库暂无媒体素材" detail="" />;
  }

  let body: React.ReactNode;
  if (filteredItems.length) {
    body = renderLibraryChoicesGrid({ filteredItems, rejectionForKind, choosing, onChoose });
  } else {
    body = (
      <PickerFilterEmpty
        canSwitchLocal={canSwitchLocal}
        onClear={onClearFilter}
        onSwitchLocal={onSwitchLocal}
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
  query,
  rejectionForKind,
  choosing,
  canSwitchLocal,
  empty,
  onClearFilter,
  onSwitchLocal,
  onChoose,
}: {
  choices: ReferenceAssetChoice[];
  loading: boolean;
  query: string;
  rejectionForKind: (kind: string) => string;
  choosing: boolean;
  canSwitchLocal: boolean;
  empty: string;
  onClearFilter: () => void;
  onSwitchLocal: () => void;
  onChoose: (choice: ReferenceAssetChoice) => Promise<boolean>;
}): React.JSX.Element {
  if (loading) {
    return (
      <PickerEmpty
        icon={<LoaderCircle className="spin" size={22} />}
        title="正在读取素材"
        detail=""
      />
    );
  }
  if (!choices.length) {
    return <PickerEmpty icon={<Library size={24} />} title={empty} detail="" />;
  }
  const visibleChoices = filterReferenceChoices(choices, query);
  if (!visibleChoices.length) {
    return (
      <PickerFilterEmpty
        canSwitchLocal={canSwitchLocal}
        onClear={onClearFilter}
        onSwitchLocal={onSwitchLocal}
      />
    );
  }
  return (
    <div className="reference-picker-grid">
      {visibleChoices.map((choice, index) => {
        const rejection = rejectionForKind(choice.kind);
        const reasonID = `reference-reason-${choice.nodeID ?? choice.assetID}-${index}`;
        return (
          <button
            key={`${choice.nodeID ?? choice.assetID}-${index}`}
            type="button"
            className="reference-picker-item"
            data-testid={`reference-asset-${choice.assetID}`}
            data-node-id={choice.nodeID}
            data-asset-id={choice.assetID}
            data-blocked={rejection ? "true" : undefined}
            aria-disabled={rejection ? "true" : undefined}
            aria-describedby={rejection ? reasonID : undefined}
            title={rejection || undefined}
            disabled={choosing}
            onClick={() => {
              if (rejection) return;
              void onChoose(choice);
            }}
          >
            <span className="reference-picker-visual">
              <MediaAssetVisual kind={choice.kind} media={choice.media} name={choice.name} />
            </span>
            <span className="reference-picker-copy">
              <strong>{choice.name}</strong>
              <small id={rejection ? reasonID : undefined} className="reference-picker-kind">
                {rejection || referenceChoiceCaption(choice)}
              </small>
            </span>
          </button>
        );
      })}
    </div>
  );
}

function referenceChoiceCaption(choice: ReferenceAssetChoice): string {
  if (choice.nodeID && choice.assetName && choice.assetName !== choice.name) {
    return `${choice.assetName} · ${mediaKindLabel(choice.kind)}`;
  }
  return mediaKindLabel(choice.kind);
}

export function PickerFilterEmpty({
  canSwitchLocal,
  onClear,
  onSwitchLocal,
}: {
  canSwitchLocal: boolean;
  onClear: () => void;
  onSwitchLocal: () => void;
}): React.JSX.Element {
  return (
    <div
      className="reference-picker-empty reference-picker-filter-empty"
      data-testid="reference-filter-empty"
    >
      <span>
        <Search size={24} />
      </span>
      <strong>没有匹配的参考素材</strong>
      <small>换一个名称，或清空筛选后重试</small>
      <div className="reference-picker-empty-actions">
        <button type="button" data-testid="reference-filter-clear" onClick={onClear}>
          清空筛选
        </button>
        <button
          type="button"
          data-testid="reference-filter-local"
          disabled={!canSwitchLocal}
          title={canSwitchLocal ? undefined : "当前没有可加入的媒体类型"}
          onClick={onSwitchLocal}
        >
          切换本地上传
        </button>
      </div>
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
  rejectionForKind: (kind: string) => string;
  choosing: boolean;
  onChoose: (item: AssetItem) => Promise<void>;
}

function renderLibraryChoicesGrid({
  filteredItems,
  rejectionForKind,
  choosing,
  onChoose,
}: RenderLibraryChoicesGridProps) {
  return (
    <div className="reference-picker-grid">
      {filteredItems.map((item, index) => {
        const rejection = rejectionForKind(item.kind);
        const reasonID = `reference-library-reason-${item.id}-${index}`;
        return (
          <button
            key={item.id}
            type="button"
            className="reference-picker-item"
            data-testid={`reference-library-item-${item.id}`}
            data-asset-id={item.id}
            data-blocked={rejection ? "true" : undefined}
            aria-disabled={rejection ? "true" : undefined}
            aria-describedby={rejection ? reasonID : undefined}
            title={rejection || undefined}
            disabled={choosing}
            onClick={() => {
              if (rejection) return;
              void onChoose(item);
            }}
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
                <small id={rejection ? reasonID : undefined} className="reference-picker-kind">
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
