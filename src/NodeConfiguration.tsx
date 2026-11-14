import {
  closestCenter,
  DndContext,
  DragOverlay,
  PointerSensor,
  useSensor,
  useSensors,
  type DragEndEvent,
  type DragStartEvent,
} from "@dnd-kit/core";
import {
  arrayMove,
  horizontalListSortingStrategy,
  SortableContext,
  useSortable,
} from "@dnd-kit/sortable";
import { CSS } from "@dnd-kit/utilities";
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type DragEvent as ReactDragEvent,
} from "react";
import { ArrowUp, Plus, Trash2, X } from "./components/ui/icons";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "./components/ui/select";
import { MediaAssetVisual } from "./components/canvas/MediaAssetVisual";
import { ReferencePicker } from "./components/canvas/ReferencePicker";
import {
  events,
  Generation,
  Nodes,
  type Asset,
  type ModelCapabilities,
  type Node,
  type NodeDraft,
  type ReferenceSlot,
} from "./mygo";
import {
  isMediaKind,
  mediaFileFrom,
  roleLabel,
  uploadBrowserMedia,
} from "./mediaAssets";
import type { SelectedNodeAnchor } from "./Canvas";

const nodeTypes = [
  { value: "text", label: "文本" },
  { value: "image", label: "图片" },
  { value: "video", label: "视频" },
  { value: "audio", label: "音频" },
];

export function NodeConfiguration({
  nodeID,
  projectID,
  anchor,
  enqueue,
  close,
}: {
  nodeID: string;
  projectID: string;
  anchor: SelectedNodeAnchor;
  enqueue: (work: () => Promise<void>) => Promise<void>;
  close: () => void;
}) {
  const dock = useRef<HTMLElement>(null);
  const current = useRef<NodeDraft | undefined>(undefined);
  const history = useRef<{ draft: NodeDraft; referencesEdited: boolean }[]>([]);
  const revision = useRef(0);
  const noticeTimer = useRef<ReturnType<typeof setTimeout> | undefined>(
    undefined,
  );
  const enqueueRef = useRef(enqueue);
  enqueueRef.current = enqueue;

  const [node, setNode] = useState<Node>();
  const [draft, setDraftState] = useState<NodeDraft>();
  const [models, setModels] = useState<ModelCapabilities[]>([]);
  const [sources, setSources] = useState<Record<string, Node>>({});
  const [pickerOpen, setPickerOpen] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [dropHover, setDropHover] = useState(false);
  const [activeSlot, setActiveSlot] = useState<string | null>(null);

  const setDraft = useCallback((value: NodeDraft) => {
    current.current = value;
    setDraftState(value);
  }, []);

  const load = useCallback(async () => {
    const [nodeRecord, draftValue] = await Promise.all([
      Nodes.getNode(nodeID),
      Nodes.getNodeDraft(nodeID),
    ]);
    const available = await Generation.listModels(nodeRecord.type);
    setNode(nodeRecord);
    setModels(available);
    setDraft(draftValue);
    setError("");
  }, [nodeID, setDraft]);

  useEffect(() => {
    let active = true;
    void load().catch((cause) => {
      if (active) setError(message(cause));
    });
    return () => {
      active = false;
    };
  }, [load]);

  useEffect(() => {
    const frame = requestAnimationFrame(() => {
      dock.current?.focus({ preventScroll: true });
    });
    return () => cancelAnimationFrame(frame);
  }, []);

  useEffect(() => {
    return events.resourceChanged.on((change) => {
      if (change.resource !== "node" && change.resource !== "asset") return;
      if (change.resource === "node" && change.id && change.id !== nodeID) return;
      void enqueueRef
        .current(async () => {
          const [nodeRecord, latest] = await Promise.all([
            Nodes.getNode(nodeID),
            Nodes.getNodeDraft(nodeID),
          ]);
          const available = await Generation.listModels(nodeRecord.type);
          setNode(nodeRecord);
          setModels(available);
          const value = current.current
            ? {
                ...current.current,
                references: latest.references,
                warnings: latest.warnings,
              }
            : latest;
          setDraft(value);
        })
        .catch((cause) => setError(message(cause)));
    });
  }, [nodeID, setDraft]);

  const referenceKey = useMemo(
    () =>
      (draft?.references ?? [])
        .filter((slot) => slot.kind === "node_reference")
        .map((slot) => slot.source_node_id)
        .sort()
        .join("|"),
    [draft?.references],
  );

  useEffect(() => {
    const ids = [...new Set(referenceKey ? referenceKey.split("|") : [])];
    if (!ids.length) {
      setSources({});
      return;
    }
    let active = true;
    void Promise.all(ids.map((id) => Nodes.getNode(id)))
      .then((records) => {
        if (!active) return;
        setSources(
          Object.fromEntries(records.map((record) => [record.id, record])),
        );
      })
      .catch(() => {});
    return () => {
      active = false;
    };
  }, [referenceKey]);

  const saveDraft = (value: NodeDraft, referencesEdited: boolean) => {
    setDraft(value);
    setSaving(true);
    const serial = ++revision.current;
    void enqueue(async () => {
      try {
        const next = referencesEdited
          ? value
          : {
              ...value,
              references: (await Nodes.getNodeDraft(nodeID)).references,
            };
        const saved = await Nodes.saveNodeDraft(nodeID, next);
        if (serial === revision.current) {
          setDraft(saved);
          setError("");
          setSaving(false);
        }
      } catch (cause) {
        if (serial === revision.current) {
          setError(message(cause));
          setSaving(false);
        }
        throw cause;
      }
    }).catch(() => {});
  };

  const edit = (value: NodeDraft, referencesEdited = false) => {
    const previous = current.current;
    if (previous) {
      history.current.push({
        draft: structuredClone(previous),
        referencesEdited,
      });
    }
    saveDraft(value, referencesEdited);
  };

  const undo = () => {
    const previous = history.current.pop();
    if (previous) saveDraft(previous.draft, previous.referencesEdited);
  };

  const showNotice = (value: string) => {
    setNotice(value);
    if (noticeTimer.current) clearTimeout(noticeTimer.current);
    noticeTimer.current = setTimeout(() => setNotice(""), 2600);
  };

  useEffect(
    () => () => {
      if (noticeTimer.current) clearTimeout(noticeTimer.current);
    },
    [],
  );

  const model = models.find((value) => value.id === draft?.model_id);
  const mode = model?.modes.find((value) => value.id === draft?.input_mode);
  const roleKinds = mode?.roles ?? {};
  const roles = Object.keys(roleKinds);
  const acceptedKinds = useMemo(
    () => new Set<string>(
      Object.values(mode?.roles ?? {}).flat().filter(isMediaKind),
    ),
    [mode],
  );

  const sourceType = (slot: ReferenceSlot) =>
    sources[slot.source_node_id]?.type ??
    node?.node_references.find(
      (reference) => reference.source_node_id === slot.source_node_id,
    )?.source_type;

  const textSlots = (draft?.references ?? [])
    .map((slot, index) => ({ slot, index }))
    .filter(
      ({ slot }) =>
        slot.kind === "node_reference" && sourceType(slot) === "text",
    );
  const mediaSlots = (draft?.references ?? [])
    .map((slot, index) => ({ slot, index }))
    .filter(
      ({ slot }) =>
        !(
          slot.kind === "node_reference" && sourceType(slot) === "text"
        ),
    );

  const slotKind = (slot: ReferenceSlot) => {
    const mime = slot.media?.mime_type ?? "";
    if (mime.startsWith("image/")) return "image";
    if (mime.startsWith("video/")) return "video";
    if (mime.startsWith("audio/")) return "audio";
    return sourceType(slot) ?? "image";
  };

  const roleFor = (kind: string) => {
    const compatible = Object.entries(roleKinds).find(([, kinds]) =>
      kinds.includes(kind),
    );
    return compatible?.[0] ?? "reference";
  };

  const addAsset = async (asset: Asset) => {
    const value = current.current;
    if (!value) return;
    if (!acceptedKinds.has(asset.kind)) {
      throw new Error("当前输入模式不接受该媒体类型");
    }
    const slot: ReferenceSlot = {
      kind: "independent_asset",
      source_node_id: "",
      asset_id: asset.id,
      role: roleFor(asset.kind),
    };
    edit({ ...value, references: [...value.references, slot] }, true);
  };

  const addBrowserFile = async (file: File) => {
    try {
      const asset = await uploadBrowserMedia(projectID, file);
      await addAsset(asset);
    } catch (cause) {
      setError(message(cause));
    }
  };

  const removeTextReference = (sourceNodeID: string) => {
    const value = current.current;
    if (!value) return;
    edit(
      {
        ...value,
        references: value.references.filter(
          (slot) =>
            slot.kind !== "node_reference" ||
            slot.source_node_id !== sourceNodeID,
        ),
      },
      true,
    );
  };

  const reorder = (from: number, to: number) => {
    const value = current.current;
    if (!value || from === to) return;
    const positions = value.references
      .map((slot, index) => ({ slot, index }))
      .filter(
        ({ slot }) =>
          !(
            slot.kind === "node_reference" &&
            sourceType(slot) === "text"
          ),
      )
      .map(({ index }) => index);
    const fromPosition = positions.indexOf(from);
    const toPosition = positions.indexOf(to);
    if (fromPosition < 0 || toPosition < 0) return;
    const order = arrayMove(positions, fromPosition, toPosition);
    const references = [...value.references];
    positions.forEach((position, index) => {
      references[position] = value.references[order[index]!]!;
    });
    edit({ ...value, references }, true);
  };

  const sensors = useSensors(
    useSensor(PointerSensor, { activationConstraint: { distance: 5 } }),
  );

  const changeNodeType = (kind: string) => {
    if (!node || node.type_locked || node.type === kind) return;
    void enqueue(async () => {
      const changed = await Nodes.changeNodeType(nodeID, kind);
      const available = await Generation.listModels(changed.type);
      const nextDraft = await Nodes.getNodeDraft(nodeID);
      setNode(changed);
      setModels(available);
      setDraft(nextDraft);
      setError("");
    }).catch((cause) => setError(message(cause)));
  };

  const changeModel = (modelID: string) => {
    const value = current.current;
    const nextModel = models.find((candidate) => candidate.id === modelID);
    if (!value || !nextModel) return;
    const inputMode = nextModel.modes.some(
      (candidate) => candidate.id === value.input_mode,
    )
      ? value.input_mode
      : (nextModel.modes[0]?.id ?? "");
    const params = Object.fromEntries(
      nextModel.parameters.map((parameter) => {
        const currentValue = value.params[parameter.key];
        return [
          parameter.key,
          parameter.values.includes(currentValue ?? "")
            ? currentValue!
            : parameter.default,
        ];
      }),
    );
    edit({ ...value, model_id: modelID, input_mode: inputMode, params });
  };

  const changeParameter = (key: string, value: string) => {
    const currentDraft = current.current;
    if (!currentDraft) return;
    edit({
      ...currentDraft,
      params: { ...currentDraft.params, [key]: value },
    });
  };

  const dragStart = (event: DragStartEvent) =>
    setActiveSlot(String(event.active.id));
  const dragEnd = (event: DragEndEvent) => {
    setActiveSlot(null);
    if (event.over) reorder(Number(event.active.id), Number(event.over.id));
  };

  const activeSlotValue =
    activeSlot === null
      ? undefined
      : draft?.references[Number(activeSlot)];

  return (
    <aside
      ref={dock}
      className="node-configuration nodrag nowheel"
      role="dialog"
      aria-label="生成配置"
      data-testid="node-configuration-dock"
      data-node-id={nodeID}
      tabIndex={-1}
      style={{
        left: anchor.centerX,
        top: anchor.bottom + 12,
        width: "min(556px, calc(100vw - 32px))",
        maxHeight: `calc(100vh - ${anchor.bottom + 24}px)`,
      }}
      onPointerDown={(event) => event.stopPropagation()}
      onWheel={(event) => event.stopPropagation()}
      onKeyDown={(event) => {
        event.stopPropagation();
        if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "z") {
          event.preventDefault();
          undo();
        }
        if (event.key === "Escape") {
          event.preventDefault();
          if (pickerOpen) setPickerOpen(false);
          else close();
        }
      }}
    >
      <div className="configuration-mode-row">
        <div
          className="configuration-mode-tabs"
          role="group"
          aria-label="输入模式"
        >
          {model?.modes.map((value) => (
            <button
              key={value.id}
              className={value.id === draft?.input_mode ? "is-active" : ""}
              type="button"
              aria-pressed={value.id === draft?.input_mode}
              onClick={() => {
                if (!draft) return;
                edit({ ...draft, input_mode: value.id });
              }}
            >
              {value.label}
            </button>
          ))}
        </div>
        <div className="configuration-dock-actions">
          <span aria-live="polite">{saving ? "正在保存" : "已保存"}</span>
          <button
            type="button"
            aria-label="关闭生成配置"
            title="关闭生成配置"
            onClick={close}
          >
            <X size={15} />
          </button>
        </div>
      </div>

      <div
        className={`configuration-slots${dropHover ? " is-drop-hover" : ""}`}
        onDragOver={(event) => {
          if (!Array.from(event.dataTransfer.types).includes("Files")) return;
          event.preventDefault();
          event.stopPropagation();
          event.dataTransfer.dropEffect = "copy";
          setDropHover(true);
        }}
        onDragLeave={(event) => {
          if (
            event.currentTarget.contains(
              event.relatedTarget as globalThis.Node | null,
            )
          ) {
            return;
          }
          setDropHover(false);
        }}
        onDrop={(event: ReactDragEvent<HTMLDivElement>) => {
          const file = mediaFileFrom(event.dataTransfer);
          if (!file) return;
          event.preventDefault();
          event.stopPropagation();
          setDropHover(false);
          void addBrowserFile(file);
        }}
      >
        <DndContext
          sensors={sensors}
          collisionDetection={closestCenter}
          onDragStart={dragStart}
          onDragEnd={dragEnd}
          onDragCancel={() => setActiveSlot(null)}
        >
          <SortableContext
            items={mediaSlots.map(({ index }) => String(index))}
            strategy={horizontalListSortingStrategy}
          >
            {mediaSlots.map(({ slot, index }, position) => (
              <SortableReferenceSlot
                key={index}
                id={String(index)}
                number={position + 1}
                slot={slot}
                kind={slotKind(slot)}
                source={
                  slot.kind === "node_reference" ? "节点关联" : "独立素材"
                }
                roles={roles}
                roleKinds={roleKinds}
                onRoleChange={(role) => {
                  const value = current.current;
                  if (!value) return;
                  edit(
                    {
                      ...value,
                      references: value.references.map(
                        (candidate, slotIndex) =>
                          slotIndex === index
                            ? { ...candidate, role }
                            : candidate,
                      ),
                    },
                    true,
                  );
                }}
                onRemove={() => {
                  const value = current.current;
                  if (!value) return;
                  edit(
                    {
                      ...value,
                      references: value.references.filter(
                        (_, slotIndex) => slotIndex !== index,
                      ),
                    },
                    true,
                  );
                }}
              />
            ))}
          </SortableContext>
          <DragOverlay>
            {activeSlotValue ? (
              <div className="reference-slot-drag-overlay">
                <MediaAssetVisual
                  kind={slotKind(activeSlotValue)}
                  media={activeSlotValue.media}
                  name={activeSlotValue.media?.name}
                  mode={
                    slotKind(activeSlotValue) === "image"
                      ? "thumbnail"
                      : "icon"
                  }
                />
              </div>
            ) : null}
          </DragOverlay>
        </DndContext>
        <button
          className="reference-slot-add"
          type="button"
          aria-label="添加参考素材"
          title="添加参考素材"
          onClick={() => setPickerOpen(true)}
        >
          <Plus size={17} />
        </button>
      </div>

      <div className="configuration-prompt-well">
        {textSlots.length ? (
          <div className="configuration-text-references">
            {textSlots.map(({ slot }) => (
              <span
                key={slot.source_node_id}
                className="configuration-text-pill"
              >
                <b aria-hidden="true">T</b>
                <span>{summary(sources[slot.source_node_id]?.text_body)}</span>
                <button
                  type="button"
                  aria-label="断开文本引用"
                  title="断开文本引用"
                  onPointerDown={(event) => event.stopPropagation()}
                  onClick={() => removeTextReference(slot.source_node_id)}
                >
                  <X size={11} />
                </button>
              </span>
            ))}
          </div>
        ) : null}
        <textarea
          aria-label="提示词"
          placeholder="描述希望生成的内容"
          value={draft?.prompt ?? ""}
          disabled={!draft}
          onChange={(event) => {
            if (!draft) return;
            edit({ ...draft, prompt: event.target.value });
          }}
        />
      </div>

      {draft?.warnings?.length || error || notice ? (
        <div
          className="configuration-feedback"
          role={error ? "alert" : "status"}
        >
          {error ? <p>{error}</p> : null}
          {notice ? <p>{notice}</p> : null}
          {draft?.warnings?.map((warning) => (
            <p key={warning}>{warning}</p>
          ))}
        </div>
      ) : null}

      <div className="configuration-footer">
        <Select
          items={nodeTypes}
          value={node?.type ?? ""}
          disabled={!node || node.type_locked}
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
          <SelectContent>
            {nodeTypes.map((item) => (
              <SelectItem key={item.value} value={item.value}>
                {item.label}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>

        <Select
          items={models.map((value) => ({
            value: value.id,
            label: value.label,
          }))}
          value={draft?.model_id ?? ""}
          onValueChange={(value) => {
            if (typeof value === "string") changeModel(value);
          }}
        >
          <SelectTrigger
            className="configuration-select configuration-model"
            aria-label="模型"
          >
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            {models.map((value) => (
              <SelectItem key={value.id} value={value.id}>
                {value.label}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>

        {model?.parameters.map((parameter) => (
          <Select
            key={parameter.key}
            items={parameter.values.map((value) => ({
              value,
              label: `${parameter.label} ${value}`,
            }))}
            value={
              parameter.values.includes(draft?.params[parameter.key] ?? "")
                ? draft!.params[parameter.key]!
                : parameter.default
            }
            onValueChange={(value) => {
              if (typeof value === "string")
                changeParameter(parameter.key, value);
            }}
          >
            <SelectTrigger
              className="configuration-select configuration-parameter"
              aria-label={parameter.label}
            >
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {parameter.values.map((value) => (
                <SelectItem key={value} value={value}>
                  {parameter.label} {value}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        ))}

        <button
          className="configuration-generate"
          type="button"
          aria-label="生成"
          title="生成"
          onClick={() => showNotice("生成任务执行将在下一阶段接入")}
        >
          <ArrowUp size={16} aria-hidden="true" />
        </button>
      </div>

      <ReferencePicker
        open={pickerOpen}
        projectID={projectID}
        acceptedKinds={acceptedKinds}
        onOpenChange={setPickerOpen}
        onChoose={addAsset}
      />
    </aside>
  );
}

function SortableReferenceSlot({
  id,
  number,
  slot,
  kind,
  source,
  roles,
  roleKinds,
  onRoleChange,
  onRemove,
}: {
  id: string;
  number: number;
  slot: ReferenceSlot;
  kind: string;
  source: string;
  roles: string[];
  roleKinds: Record<string, string[]>;
  onRoleChange: (role: string) => void;
  onRemove: () => void;
}) {
  const sortable = useSortable({ id });
  const compatibleRoles = roles.filter(
    (role) => role === slot.role || roleKinds[role]?.includes(kind),
  );
  return (
    <article
      ref={sortable.setNodeRef}
      className={`reference-slot${sortable.isDragging ? " is-dragging" : ""}`}
      data-testid={`reference-slot-${number}`}
      data-slot-asset={slot.asset_id}
      aria-label={`参考素材 ${number}`}
      style={{
        transform: CSS.Transform.toString(sortable.transform),
        transition: sortable.transition,
      }}
      {...sortable.attributes}
      onPointerDown={(event) => {
        sortable.listeners?.onPointerDown?.(event);
        event.stopPropagation();
      }}
    >
      <div className="reference-slot-visual">
        <MediaAssetVisual
          kind={kind}
          media={slot.media}
          name={slot.media?.name}
          mode={kind === "image" ? "thumbnail" : "icon"}
        />
      </div>
      <span className="reference-slot-source">{source}</span>
      <Select
        items={compatibleRoles.map((role) => ({
          value: role,
          label: roleLabel(role),
        }))}
        value={slot.role}
        onValueChange={(value) => {
          if (typeof value === "string") onRoleChange(value);
        }}
      >
        <SelectTrigger
          className="reference-slot-role"
          aria-label={`参考素材 ${number} 用途`}
          onPointerDown={(event) => event.stopPropagation()}
        >
          <SelectValue>
            {(value) => roleLabel(String(value ?? ""))}
          </SelectValue>
        </SelectTrigger>
        <SelectContent>
          {compatibleRoles.map((role) => (
            <SelectItem key={role} value={role}>
              {roleLabel(role)}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
      <button
        className="reference-slot-remove"
        type="button"
        aria-label={`移除参考素材 ${number}`}
        title="移除参考素材"
        onPointerDown={(event) => event.stopPropagation()}
        onClick={onRemove}
      >
        <Trash2 size={10} />
      </button>
    </article>
  );
}

function summary(value?: string) {
  const text = (value ?? "").replace(/\s+/g, " ").trim();
  if (!text) return "文本节点";
  return text.length > 24 ? `${text.slice(0, 24)}…` : text;
}

function message(error: unknown) {
  return error instanceof Error ? error.message : "生成配置操作失败";
}
