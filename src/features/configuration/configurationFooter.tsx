import {
  modelCapsuleWidth,
  type FooterParameterPartition,
} from "@/features/configuration/draftHelpers";
import type { ProviderManagerHandle } from "@/features/providers/ProviderManagerContext";
import type { Dispatch, SetStateAction } from "react";
import { ArrowUp, ChevronDown, LoaderCircle, Server } from "@/components/ui/icons";
import { SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { ConfigurationSelect, MoreParameters, ParameterControl } from "./ConfigurationControls";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { type ModelCapabilities, type Node, type NodeDraft } from "@/mygo";
import { modelKey } from "./configurationModelIdentity";
import { type RenderNodeConfigurationInput } from "./configurationPanelView";

const nodeTypes = [
  { value: "text", label: "文本" },
  { value: "image", label: "图片" },
  { value: "video", label: "视频" },
  { value: "audio", label: "音频" },
];

interface RenderConfigurationModelPickerProps {
  modelPopoverOpen: boolean;
  setModelPopoverOpen: Dispatch<SetStateAction<boolean>>;
  readOnly: boolean;
  modelDisplay: { name: string; provider: string };
  width: number | undefined;
  providerManager: ProviderManagerHandle;
  restoreDockFocus: () => void;
  models: ModelCapabilities[];
  draft: NodeDraft | undefined;
  changeModel: (providerID: string, modelID: string) => void;
}

function renderConfigurationModelPicker({
  modelPopoverOpen,
  setModelPopoverOpen,
  readOnly,
  modelDisplay,
  width,
  providerManager,
  restoreDockFocus,
  models,
  draft,
  changeModel,
}: RenderConfigurationModelPickerProps) {
  return (
    <Popover open={modelPopoverOpen} onOpenChange={setModelPopoverOpen}>
      <PopoverTrigger
        className="configuration-model-trigger"
        style={{ width }}
        data-testid="configuration-model-trigger"
        aria-label="模型"
        type="button"
        disabled={readOnly}
      >
        <span className="configuration-model-name">{modelDisplay.name}</span>
        {modelDisplay.provider ? (
          <>
            <span className="configuration-model-separator" aria-hidden="true">
              ·
            </span>
            <span className="configuration-model-provider">{modelDisplay.provider}</span>
          </>
        ) : null}
        <ChevronDown className="configuration-model-chevron" size={12} aria-hidden="true" />
      </PopoverTrigger>
      <PopoverContent
        className="configuration-model-popover"
        data-testid="configuration-model-popover"
        align="start"
        sideOffset={8}
      >
        <header className="configuration-model-popover-header">
          <span>选择模型</span>
          <button
            data-testid="config-manage-providers"
            type="button"
            onClick={() => {
              setModelPopoverOpen(false);
              providerManager.openProviderManager({ onClose: restoreDockFocus });
            }}
          >
            <Server size={12} />
            管理服务商
          </button>
        </header>
        {models.length ? (
          <div className="configuration-model-options">
            {models.map((candidate) => (
              <button
                key={modelKey(candidate)}
                className={`configuration-model-option${
                  candidate.provider_id === draft?.provider_id && candidate.id === draft?.model_id
                    ? " is-active"
                    : ""
                }`}
                type="button"
                role="option"
                data-provider-id={candidate.provider_id}
                data-model-id={candidate.id}
                aria-selected={
                  candidate.provider_id === draft?.provider_id && candidate.id === draft?.model_id
                }
                onClick={() => {
                  changeModel(candidate.provider_id, candidate.id);
                  setModelPopoverOpen(false);
                }}
              >
                <span className="configuration-model-option-name">{candidate.label}</span>
                <span className="configuration-model-option-provider">
                  · {candidate.provider_name}
                </span>
              </button>
            ))}
          </div>
        ) : (
          <p className="configuration-model-empty">还没有可用的模型</p>
        )}
      </PopoverContent>
    </Popover>
  );
}

interface RenderConfigurationFooterProps {
  node: Node | undefined;
  suspended: boolean;
  readOnly: boolean;
  changeNodeType: (kind: string) => void;
  context: RenderNodeConfigurationInput;
  footerParameters: FooterParameterPartition;
  draft: NodeDraft | undefined;
  model: ModelCapabilities | undefined;
  changeParameter: (key: string, value: string) => void;
  generate: () => Promise<void>;
  submitting: boolean;
}

export function renderConfigurationFooter({
  node,
  suspended,
  readOnly,
  changeNodeType,
  context,
  footerParameters,
  draft,
  model,
  changeParameter,
  generate,
  submitting,
}: RenderConfigurationFooterProps): React.JSX.Element {
  return (
    <div className="configuration-footer">
      {(() => {
        const nodeTypeItems = node?.type_locked
          ? nodeTypes.filter((item) => item.value === node.type)
          : nodeTypes;
        return (
          <ConfigurationSelect
            suspended={suspended}
            items={nodeTypeItems}
            value={node?.type ?? ""}
            disabled={!node || readOnly}
            onValueChange={(value) => {
              if (typeof value === "string") changeNodeType(value);
            }}
          >
            <SelectTrigger
              className="configuration-select configuration-node-type"
              aria-label="节点类型"
              title={node?.type_locked ? "节点类型已锁定" : "节点类型"}
            >
              <SelectValue />
            </SelectTrigger>
            <SelectContent finalFocus={!suspended}>
              {nodeTypeItems.map((item) => (
                <SelectItem key={item.value} value={item.value}>
                  {item.label}
                </SelectItem>
              ))}
            </SelectContent>
          </ConfigurationSelect>
        );
      })()}

      {renderConfigurationModelPicker({
        ...context,
        width: node?.type === "audio" && model ? modelCapsuleWidth(model) : undefined,
      })}

      {footerParameters.inlineParams.map((parameter) => (
        <ParameterControl
          key={`${draft?.provider_id ?? ""}:${draft?.model_id ?? ""}:${parameter.key}`}
          parameter={parameter}
          value={draft?.params[parameter.key] ?? parameter.default}
          constraints={model?.constraints ?? []}
          params={draft?.params ?? {}}
          providerID={draft?.provider_id ?? ""}
          modelID={draft?.model_id ?? ""}
          suspended={suspended}
          readOnly={readOnly}
          onChange={(value) => changeParameter(parameter.key, value)}
        />
      ))}

      <MoreParameters
        parameters={footerParameters.moreParams}
        constraints={model?.constraints ?? []}
        params={draft?.params ?? {}}
        providerID={draft?.provider_id ?? ""}
        modelID={draft?.model_id ?? ""}
        suspended={suspended}
        readOnly={readOnly}
        onChange={changeParameter}
      />

      <button
        className="configuration-generate"
        type="button"
        aria-label="生成"
        title="生成"
        disabled={readOnly || !draft}
        onClick={() => void generate()}
      >
        {submitting ? (
          <LoaderCircle className="spin" size={15} aria-hidden="true" />
        ) : (
          <ArrowUp size={16} aria-hidden="true" />
        )}
      </button>
    </div>
  );
}
