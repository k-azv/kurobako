import {
  closestCenter,
  DndContext,
  DragOverlay,
  KeyboardSensor,
  PointerSensor,
  useSensor,
  useSensors,
  type DragEndEvent,
  type DragStartEvent,
} from "@dnd-kit/core";
import {
  arrayMove,
  horizontalListSortingStrategy,
  sortableKeyboardCoordinates,
  SortableContext,
  useSortable,
} from "@dnd-kit/sortable";
import { CSS } from "@dnd-kit/utilities";
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ClipboardEvent as ReactClipboardEvent,
  type DragEvent as ReactDragEvent,
} from "react";
import type { SelectRootProps } from "@base-ui/react/select";
import {
  ArrowUp,
  AudioLines,
  Film,
  ImageIcon,
  Plus,
  XIcon,
} from "./components/ui/icons";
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
  Assets,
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
  mediaKindFromFile,
  mediaKindFromPath,
  mediaKindLabel,
  roleLabel,
  uploadBrowserMedia,
} from "./mediaAssets";
import type { SelectedNodeAnchor } from "./Canvas";
import { isMissingNode } from "./nodeErrors";

const nodeTypes = [
  { value: "text", label: "文本" },
  { value: "image", label: "图片" },
  { value: "video", label: "视频" },
  { value: "audio", label: "音频" },
];

const configurationGap = 12;
const configurationMargin = 16;
const configurationMinimumHeight = 220;
const quotaKinds = ["image", "video", "audio"] as const;
type QuotaKind = (typeof quotaKinds)[number];

const quotaIcons = {
  image: ImageIcon,
  video: Film,
  audio: AudioLines,
};

const quotaLabels: Record<QuotaKind, string> = {
  image: "图片参考",
  video: "视频参考",
  audio: "音频参考",
};

export function NodeConfiguration({
  nodeID,
  projectID,
  anchor,
  suspended,
  enqueue,
  close,
}: {
  nodeID: string;
  projectID: string;
  anchor: SelectedNodeAnchor;
  suspended: boolean;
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
  const active = useRef(true);
  const nodeDeleted = useRef(false);
  const deletedSources = useRef(new Set<string>());
  const enqueueRef = useRef(enqueue);
  const closeRef = useRef(close);
  const suspendedRef = useRef(suspended);
  enqueueRef.current = enqueue;
  closeRef.current = close;
  suspendedRef.current = suspended;

  const closeDeletedNode = useCallback(() => {
    if (nodeDeleted.current) return;
    nodeDeleted.current = true;
    if (noticeTimer.current) {
      clearTimeout(noticeTimer.current);
      noticeTimer.current = undefined;
    }
    closeRef.current();
  }, []);

  const closeIfMissingNode = useCallback(
    (cause: unknown) => {
      if (!isMissingNode(cause)) return false;
      closeDeletedNode();
      return true;
    },
    [closeDeletedNode],
  );

  const [node, setNode] = useState<Node>();
  const [draft, setDraftState] = useState<NodeDraft>();
  const [models, setModels] = useState<ModelCapabilities[]>([]);
  const [sources, setSources] = useState<Record<string, Node>>({});
  const [pickerOpen, setPickerOpen] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [dropHover, setDropHover] = useState(false);
  const [activeSlot, setActiveSlot] = useState<string | null>(null);
  const resumedFromSuspension = useRef(false);
  const layout = configurationLayout(anchor);

  const setDraft = useCallback((value: NodeDraft | undefined) => {
    current.current = value;
    setDraftState(value);
  }, []);

  const load = useCallback(async () => {
    const [nodeRecord, draftValue] = await Promise.all([
      Nodes.getNode(nodeID),
      Nodes.getNodeDraft(nodeID),
    ]);
    if (!active.current || nodeDeleted.current) return;
    const available = await Generation.listModels(nodeRecord.type);
    if (!active.current || nodeDeleted.current) return;
    setNode(nodeRecord);
    setModels(available);
    setDraft(draftValue);
    setError("");
  }, [nodeID, setDraft]);

  const loadSources = useCallback(async (sourceIDs: string[]) => {
    if (!active.current || nodeDeleted.current) return;
    const liveIDs = sourceIDs.filter(
      (sourceID) => !deletedSources.current.has(sourceID),
    );
    if (!liveIDs.length) {
      setSources({});
      return;
    }
    const settled = await Promise.allSettled(
      liveIDs.map((sourceID) => Nodes.getNode(sourceID)),
    );
    if (!active.current || nodeDeleted.current) return;
    const records = settled.flatMap((result) =>
      result.status === "fulfilled" &&
      !deletedSources.current.has(result.value.id)
        ? [result.value]
        : [],
    );
    setSources(
      Object.fromEntries(records.map((record) => [record.id, record])),
    );
  }, []);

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
    active.current = true;
    void load().catch((cause) => {
      if (!active.current || nodeDeleted.current) return;
      if (closeIfMissingNode(cause)) return;
      setError(message(cause));
    });
    return () => {
      active.current = false;
    };
  }, [closeIfMissingNode, load]);

  useEffect(() => {
    const frame = requestAnimationFrame(() => {
      if (!suspendedRef.current) {
        dock.current?.focus({ preventScroll: true });
      }
    });
    return () => cancelAnimationFrame(frame);
  }, []);

  useLayoutEffect(() => {
    if (suspended) {
      const focused = document.activeElement;
      if (focused instanceof HTMLElement && dock.current?.contains(focused)) {
        focused.blur();
      }
      setPickerOpen(false);
      setDropHover(false);
      setActiveSlot(null);
      resumedFromSuspension.current = true;
      return;
    }
    if (!resumedFromSuspension.current) return;
    resumedFromSuspension.current = false;
    const frame = requestAnimationFrame(() => {
      if (!suspendedRef.current) {
        dock.current?.focus({ preventScroll: true });
      }
    });
    return () => cancelAnimationFrame(frame);
  }, [suspended]);

  useEffect(() => {
    const sourceIDs = new Set(
      referenceKey ? referenceKey.split("|") : [],
    );
    return events.resourceChanged.on((change) => {
      if (!active.current || nodeDeleted.current) return;
      if (
        change.resource === "node" &&
        change.kind === "deleted" &&
        change.id === nodeID
      ) {
        closeDeletedNode();
        return;
      }
      if (change.resource !== "node" && change.resource !== "asset") return;
      if (
        change.resource === "node" &&
        change.kind === "deleted" &&
        change.id &&
        sourceIDs.has(change.id)
      ) {
        const deletedID = change.id;
        deletedSources.current.add(deletedID);
        setSources((current) => {
          const next = { ...current };
          delete next[deletedID];
          return next;
        });
      }
      if (
        change.resource === "node" &&
        change.id &&
        change.id !== nodeID &&
        !sourceIDs.has(change.id)
      ) {
        return;
      }
      void enqueueRef
        .current(async () => {
          try {
            const [nodeRecord, latest] = await Promise.all([
              Nodes.getNode(nodeID),
              Nodes.getNodeDraft(nodeID),
            ]);
            if (!active.current || nodeDeleted.current) return;
            const available = await Generation.listModels(nodeRecord.type);
            if (!active.current || nodeDeleted.current) return;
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
            await loadSources(
              value.references
                .filter((slot) => slot.kind === "node_reference")
                .map((slot) => slot.source_node_id),
            );
          } catch (cause) {
            if (!active.current || nodeDeleted.current) return;
            if (closeIfMissingNode(cause)) return;
            setError(message(cause));
          }
        })
        .catch(() => {});
    });
  }, [
    closeDeletedNode,
    closeIfMissingNode,
    loadSources,
    nodeID,
    referenceKey,
    setDraft,
  ]);

  useEffect(() => {
    if (!active.current || nodeDeleted.current) return;
    const ids = [...new Set(referenceKey ? referenceKey.split("|") : [])];
    void loadSources(ids);
  }, [loadSources, referenceKey]);

  const saveDraft = (value: NodeDraft, referencesEdited: boolean) => {
    if (!active.current || nodeDeleted.current) return;
    setDraft(value);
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
        if (
          serial === revision.current &&
          active.current &&
          !nodeDeleted.current
        ) {
          setDraft(saved);
          setError("");
        }
      } catch (cause) {
        if (!active.current || nodeDeleted.current) return;
        if (closeIfMissingNode(cause)) return;
        if (serial === revision.current) {
          setError(message(cause));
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

  const countReferences = (kind: string) =>
    (draft?.references ?? []).filter((slot) => slotKind(slot) === kind).length;

  const limitFor = (kind: string) => mode?.limits[kind];

  const atLimit = (kind: string) => {
    const maximum = limitFor(kind);
    return maximum !== undefined && countReferences(kind) >= maximum;
  };

  const limitMessage = (kind: string) =>
    `该输入模式最多支持 ${limitFor(kind)} 个${mediaKindLabel(kind)}参考`;

  const referenceError = (kind: string) => {
    if (!acceptedKinds.has(kind)) {
      return "当前输入模式不接受该媒体类型";
    }
    if (atLimit(kind)) {
      return limitMessage(kind);
    }
    return "";
  };

  const remainingAcceptedKinds = [...acceptedKinds].filter(
    (kind) => !referenceError(kind),
  );

  const roleFor = (kind: string) => {
    const compatible = Object.entries(roleKinds).find(([, kinds]) =>
      kinds.includes(kind),
    );
    return compatible?.[0] ?? "reference";
  };

  const appendAsset = (asset: Asset) => {
    const value = current.current;
    if (!value) return;
    const slot: ReferenceSlot = {
      kind: "independent_asset",
      source_node_id: "",
      asset_id: asset.id,
      role: roleFor(asset.kind),
    };
    setError("");
    edit({ ...value, references: [...value.references, slot] }, true);
  };

  const addAsset = async (asset: Asset) => {
    const rejection = referenceError(asset.kind);
    if (rejection) throw new Error(rejection);
    appendAsset(asset);
  };

  const addLocalPath = async (path: string) => {
    const guessedKind = mediaKindFromPath(path);
    const rejection = guessedKind ? referenceError(guessedKind) : "";
    if (rejection) throw new Error(rejection);
    let uploaded: Asset | undefined;
    try {
      uploaded = await Assets.importMediaFile(projectID, path);
      if (uploaded.kind !== guessedKind) {
        const actualRejection = referenceError(uploaded.kind);
        if (actualRejection) throw new Error(actualRejection);
      }
      appendAsset(uploaded);
    } catch (cause) {
      if (uploaded) {
        await Assets.deleteAsset(uploaded.id).catch(() => {});
      }
      throw cause;
    }
  };

  const addBrowserFile = async (file: File) => {
    const kind = mediaKindFromFile(file);
    if (!kind) {
      setError("无法识别媒体类型");
      return;
    }
    const rejection = referenceError(kind);
    if (rejection) {
      setError(rejection);
      return;
    }
    let uploaded: Asset | undefined;
    try {
      uploaded = await uploadBrowserMedia(projectID, file);
      if (uploaded.kind !== kind) {
        const actualRejection = referenceError(uploaded.kind);
        if (actualRejection) throw new Error(actualRejection);
      }
      appendAsset(uploaded);
    } catch (cause) {
      if (uploaded) {
        await Assets.deleteAsset(uploaded.id).catch(() => {});
      }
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
    useSensor(KeyboardSensor, {
      coordinateGetter: sortableKeyboardCoordinates,
    }),
  );

  const changeNodeType = (kind: string) => {
    if (!node || node.type_locked || node.type === kind) return;
    void enqueue(async () => {
      try {
        const changed = await Nodes.changeNodeType(nodeID, kind);
        if (!active.current || nodeDeleted.current) return;
        history.current = [];
        revision.current += 1;
        setNode(changed);
        setModels([]);
        setDraft(undefined);
        const [available, nextDraft] = await Promise.all([
          Generation.listModels(changed.type),
          Nodes.getNodeDraft(nodeID),
        ]);
        if (!active.current || nodeDeleted.current) return;
        setModels(available);
        setDraft(nextDraft);
        setError("");
      } catch (cause) {
        if (!active.current || nodeDeleted.current) return;
        if (closeIfMissingNode(cause)) return;
        setError(message(cause));
      }
    }).catch(() => {});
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
  const imageSlots = mediaSlots.filter(({ slot }) => slotKind(slot) === "image");
  const quotaEntries = quotaKinds.flatMap((kind) => {
    const maximum = mode?.limits[kind] ?? 0;
    if (maximum <= 0) return [];
    const used = countReferences(kind);
    return [{ kind, used, maximum }];
  });

  return (
    <aside
      ref={dock}
      className="node-configuration nodrag nowheel"
      role="dialog"
      aria-label="生成配置"
      aria-hidden={suspended}
      inert={suspended}
      data-testid="node-configuration-dock"
      data-node-id={nodeID}
      data-placement={layout.placement}
      data-suspended={suspended}
      tabIndex={-1}
      style={{
        left: layout.left,
        top: layout.top,
        bottom: layout.bottom,
        width: layout.width,
        maxHeight: layout.maxHeight,
      }}
      onPointerDown={(event) => event.stopPropagation()}
      onWheel={(event) => event.stopPropagation()}
      onPaste={(event: ReactClipboardEvent<HTMLElement>) => {
        const file = mediaFileFrom(event.clipboardData);
        if (!file) return;
        event.preventDefault();
        event.stopPropagation();
        void addBrowserFile(file);
      }}
      onKeyDown={(event) => {
        if (suspended) {
          event.preventDefault();
          event.stopPropagation();
          return;
        }
        const undoing =
          (event.ctrlKey || event.metaKey) &&
          event.key.toLowerCase() === "z";
        if (
          undoing ||
          event.key === "Delete" ||
          event.key === "Backspace" ||
          event.key === "Escape"
        ) {
          event.stopPropagation();
        }
        if (undoing) {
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
        {quotaEntries.length ? (
          <div className="configuration-quota" aria-label="参考素材配额">
            {quotaEntries.map((entry) => {
              const Icon = quotaIcons[entry.kind];
              return (
                <span
                  key={entry.kind}
                  className="quota-chip"
                  aria-label={`${quotaLabels[entry.kind]} ${entry.used}/${entry.maximum}`}
                >
                  <Icon size={12} aria-hidden="true" />
                  <span>
                    {entry.used}/{entry.maximum}
                  </span>
                </span>
              );
            })}
          </div>
        ) : null}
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
        <button
          className="reference-slot-add"
          type="button"
          aria-label="添加参考素材"
          title="添加参考素材"
          onClick={() => {
            if (acceptedKinds.size > 0 && remainingAcceptedKinds.length === 0) {
              const blockedKind = [...acceptedKinds][0];
              if (blockedKind) setError(limitMessage(blockedKind));
              return;
            }
            setPickerOpen(true);
          }}
        >
          <Plus size={17} />
        </button>
        {mediaSlots.length ? (
          <span className="slot-divider" aria-hidden="true" />
        ) : null}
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
                suspended={suspended}
                imageOrdinal={
                  imageSlots.findIndex(
                    ({ index: candidateIndex }) => candidateIndex === index,
                  ) + 1
                }
                imageSlotCount={imageSlots.length}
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
                        (unusedReference, slotIndex) => slotIndex !== index,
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
                  <XIcon size={11} />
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

      {draft?.warnings?.length || error ? (
        <div
          className="configuration-feedback"
          role={error ? "alert" : "status"}
        >
          {error ? <p>{error}</p> : null}
          {draft?.warnings?.map((warning) => (
            <p key={warning}>{warning}</p>
          ))}
        </div>
      ) : null}
      {notice ? (
        <div className="configuration-notice" role="status">
          {notice}
        </div>
      ) : null}

      <div className="configuration-footer">
        <ConfigurationSelect
          suspended={suspended}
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
          <SelectContent finalFocus={!suspended}>
            {nodeTypes.map((item) => (
              <SelectItem key={item.value} value={item.value}>
                {item.label}
              </SelectItem>
            ))}
          </SelectContent>
        </ConfigurationSelect>

        <ConfigurationSelect
          suspended={suspended}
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
          <SelectContent finalFocus={!suspended}>
            {models.map((value) => (
              <SelectItem key={value.id} value={value.id}>
                {value.label}
              </SelectItem>
            ))}
          </SelectContent>
        </ConfigurationSelect>

        {model?.parameters.map((parameter) => (
          <ConfigurationSelect
            key={parameter.key}
            suspended={suspended}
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
            <SelectContent finalFocus={!suspended}>
              {parameter.values.map((value) => (
                <SelectItem key={value} value={value}>
                  {parameter.label} {value}
                </SelectItem>
              ))}
            </SelectContent>
          </ConfigurationSelect>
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
        suspended={suspended}
        projectID={projectID}
        acceptedKinds={acceptedKinds}
        kindError={referenceError}
        onOpenChange={setPickerOpen}
        onChoose={addAsset}
        onChoosePath={addLocalPath}
      />
    </aside>
  );
}

function ConfigurationSelect({
  suspended,
  open,
  onOpenChange,
  children,
  ...props
}: SelectRootProps<string> & { suspended: boolean }) {
  const [uncontrolledOpen, setUncontrolledOpen] = useState(false);

  useLayoutEffect(() => {
    if (suspended) setUncontrolledOpen(false);
  }, [suspended]);

  return (
    <Select
      {...props}
      open={suspended ? false : (open ?? uncontrolledOpen)}
      onOpenChange={(nextOpen, details) => {
        if (suspended) {
          setUncontrolledOpen(false);
          return;
        }
        if (open === undefined) setUncontrolledOpen(nextOpen);
        onOpenChange?.(nextOpen, details);
      }}
    >
      {children}
    </Select>
  );
}

function SortableReferenceSlot({
  id,
  number,
  slot,
  kind,
  suspended,
  imageOrdinal,
  imageSlotCount,
  roles,
  roleKinds,
  onRoleChange,
  onRemove,
}: {
  id: string;
  number: number;
  slot: ReferenceSlot;
  kind: string;
  suspended: boolean;
  imageOrdinal: number;
  imageSlotCount: number;
  roles: string[];
  roleKinds: Record<string, string[]>;
  onRoleChange: (role: string) => void;
  onRemove: () => void;
}) {
  const sortable = useSortable({ id });
  const compatibleRoles = roles.filter(
    (role) => role === slot.role || roleKinds[role]?.includes(kind),
  );
  const chooseRole = compatibleRoles.length > 1;
  const showImageOrdinal =
    !chooseRole && kind === "image" && imageSlotCount > 1;
  return (
    <article
      ref={sortable.setNodeRef}
      className={`reference-slot${sortable.isDragging ? " is-dragging" : ""}`}
      data-testid={`reference-slot-${number}`}
      data-slot-asset={slot.asset_id}
      aria-label={`参考素材 ${number}`}
      {...sortable.attributes}
      {...sortable.listeners}
      tabIndex={0}
      style={{
        transform: CSS.Transform.toString(sortable.transform),
        transition: sortable.transition,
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
      {chooseRole ? (
        <ConfigurationSelect
          suspended={suspended}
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
            data-testid={`reference-slot-${number}-role`}
            aria-label={`参考素材 ${number} 用途`}
            onPointerDown={(event) => event.stopPropagation()}
          >
            <SelectValue>
              {(value) => roleLabel(String(value ?? ""))}
            </SelectValue>
          </SelectTrigger>
          <SelectContent finalFocus={!suspended}>
            {compatibleRoles.map((role) => (
              <SelectItem key={role} value={role}>
                {roleLabel(role)}
              </SelectItem>
            ))}
          </SelectContent>
        </ConfigurationSelect>
      ) : null}
      {showImageOrdinal ? (
        <span className="reference-slot-role-label">图{imageOrdinal}</span>
      ) : null}
      <button
        className="reference-slot-remove"
        type="button"
        aria-label={`移除参考素材 ${number}`}
        title="移除参考素材"
        onPointerDown={(event) => event.stopPropagation()}
        onClick={onRemove}
      >
        <XIcon size={10} />
      </button>
    </article>
  );
}

function summary(value?: string) {
  const text = (value ?? "").replace(/\s+/g, " ").trim();
  if (!text) return "文本节点";
  return text.length > 24 ? `${text.slice(0, 24)}…` : text;
}

function configurationLayout(anchor: SelectedNodeAnchor): {
  left: number;
  top?: number;
  bottom?: number;
  width: number;
  maxHeight: number;
  placement: "above" | "below" | "viewport";
} {
  const viewportWidth = window.innerWidth;
  const viewportHeight = window.innerHeight;
  const width = Math.min(
    556,
    Math.max(1, viewportWidth - configurationMargin * 2),
  );
  const halfWidth = width / 2;
  const maximumLeft = Math.max(
    configurationMargin + halfWidth,
    viewportWidth - configurationMargin - halfWidth,
  );
  const left = Math.min(
    Math.max(anchor.centerX, configurationMargin + halfWidth),
    maximumLeft,
  );
  const availableBelow =
    viewportHeight - anchor.bottom - configurationGap - configurationMargin;
  const availableAbove =
    anchor.y - configurationGap - configurationMargin;
  let placement: "above" | "below" | "viewport" = "below";
  if (availableBelow < configurationMinimumHeight) {
    placement = availableAbove > availableBelow ? "above" : "below";
  }
  if (availableBelow < 1 && availableAbove < 1) {
    placement = "viewport";
  }
  if (placement === "viewport") {
    return {
      left,
      top: configurationMargin,
      width,
      maxHeight: Math.max(1, viewportHeight - configurationMargin * 2),
      placement,
    };
  }
  if (placement === "above") {
    const maximumBottom = Math.max(
      configurationMargin,
      viewportHeight - configurationMargin - 1,
    );
    const bottom = Math.min(
      Math.max(configurationMargin, viewportHeight - anchor.y + configurationGap),
      maximumBottom,
    );
    return {
      left,
      bottom,
      width,
      maxHeight: Math.max(1, viewportHeight - configurationMargin - bottom),
      placement,
    };
  }
  const maximumTop = Math.max(
    configurationMargin,
    viewportHeight - configurationMargin - 1,
  );
  const top = Math.min(
    Math.max(configurationMargin, anchor.bottom + configurationGap),
    maximumTop,
  );
  return {
    left,
    top,
    width,
    maxHeight: Math.max(1, viewportHeight - configurationMargin - top),
    placement,
  };
}

function message(error: unknown) {
  return error instanceof Error ? error.message : "生成配置操作失败";
}
