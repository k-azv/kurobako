import type { Dispatch, SetStateAction } from "react";
import { Plus, RefreshCw, XIcon } from "@/components/ui/icons";
import { Button } from "@/components/ui/button";
import { type ProviderSummary } from "@/mygo";
import { type ProviderForm } from "./providerForm";

interface ModelGroupProps {
  title: string;
  values: string[];
  onRemove?: (value: string) => void;
  disabled: boolean;
}

function ModelGroup({ title, values, onRemove, disabled }: ModelGroupProps): React.JSX.Element {
  return (
    <div className="provider-model-group">
      <span>{title}</span>
      {values.length ? (
        <div className="provider-model-list">
          {values.map((value) => (
            <span key={value} className="provider-model-chip">
              {value}
              {onRemove ? (
                <button
                  type="button"
                  aria-label={`移除模型 ${value}`}
                  title="移除"
                  disabled={disabled}
                  onClick={() => onRemove(value)}
                >
                  <XIcon size={10} />
                </button>
              ) : null}
            </span>
          ))}
        </div>
      ) : (
        <p>暂无模型</p>
      )}
    </div>
  );
}

interface ProviderModelsProps {
  form: ProviderForm;
  busy: boolean;
  discoverDisabled: boolean;
  discoverModels: () => Promise<void>;
  manualModel: string;
  setManualModel: Dispatch<SetStateAction<string>>;
  addManualModel: () => void;
  setForm: Dispatch<SetStateAction<ProviderForm>>;
  editing: ProviderSummary | null;
}

export function ProviderModels({
  form,
  busy,
  discoverDisabled,
  discoverModels,
  manualModel,
  setManualModel,
  addManualModel,
  setForm,
  editing,
}: ProviderModelsProps): React.JSX.Element | null {
  return form.track === "text" ? (
    <section className="provider-models">
      <header>
        <h4>可用模型</h4>
        <Button
          data-testid="provider-discover-models"
          type="button"
          variant="ghost"
          size="sm"
          disabled={busy || discoverDisabled}
          onClick={() => void discoverModels()}
        >
          <RefreshCw size={12} />
          拉取模型
        </Button>
      </header>
      {discoverDisabled ? <p className="provider-model-hint">保存连接配置后可拉取模型</p> : null}
      <div className="provider-model-compose">
        <input
          data-testid="provider-manual-model-input"
          value={manualModel}
          placeholder="输入模型 ID，回车添加"
          disabled={busy}
          onChange={(event) => setManualModel(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === "Enter") {
              event.preventDefault();
              addManualModel();
            }
          }}
        />
        <Button
          data-testid="provider-add-manual-model"
          type="button"
          size="sm"
          variant="secondary"
          disabled={busy}
          onClick={addManualModel}
        >
          <Plus size={12} />
          添加
        </Button>
      </div>
      <ModelGroup
        title="手动添加"
        values={form.manualModels}
        disabled={busy}
        onRemove={(value) =>
          setForm({
            ...form,
            manualModels: form.manualModels.filter((model) => model !== value),
          })
        }
      />
      <ModelGroup title="远端拉取" values={editing?.discovered_models ?? []} disabled={busy} />
    </section>
  ) : null;
}
