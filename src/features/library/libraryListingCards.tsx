import type { DragPayload } from "@/features/library/libraryTypes";
import type { Dispatch, SetStateAction } from "react";
import { Folder as FolderIcon } from "@/components/ui/icons";
import { type AssetItem, type Folder, type LibrarySnapshot, type SavedPrompt } from "@/mygo";
import { mediaKindLabel } from "@/features/media/mediaAssets";
import { InlineNameInput } from "./InlineNameInput";
import { LibraryAssetItemCard, LibraryFolderCard, SavedPromptCard } from "./LibraryCards";
import { directFolderCount } from "./libraryTree";
import type {
  ApplyPromptOutcome,
  ClipboardItem,
  InlineEditState,
  ItemFilter,
  LibraryScope,
} from "./libraryTypes";
import { type SelectedNodeInfo, type SelectionState, type MoveTarget } from "./libraryPanelTypes";

export function canApplyPromptToSelected(
  prompt: SavedPrompt,
  selectedNode?: SelectedNodeInfo,
): boolean {
  return Boolean(
    selectedNode && selectedNode.type === prompt.node_kind && !selectedNode.taskLocked,
  );
}

export function promptApplyLabel(
  prompt: SavedPrompt | null,
  selectedNode?: SelectedNodeInfo,
): string {
  if (!prompt) return "应用";
  if (canApplyPromptToSelected(prompt, selectedNode)) return "应用到选中节点";
  return `新建${mediaKindLabel(prompt.node_kind)}节点`;
}

interface RenderLibraryPromptsProps {
  itemFilter: ItemFilter;
  visiblePrompts: SavedPrompt[];
  selectedNode: SelectedNodeInfo | undefined;
  selection: SelectionState | null;
  clipboard: ClipboardItem | null;
  inlineEdit: InlineEditState | null;
  applyingPrompt: string;
  deleting: string;
  setSelection: Dispatch<SetStateAction<SelectionState | null>>;
  beginDrag: (payload: DragPayload, event: React.PointerEvent<HTMLElement>) => void;
  setPromptDetail: Dispatch<SetStateAction<SavedPrompt | null>>;
  applyPrompt: (prompt: SavedPrompt, nodeID?: string) => Promise<ApplyPromptOutcome>;
  setInlineEdit: Dispatch<SetStateAction<InlineEditState | null>>;
  commitRename: (
    kind: InlineEditState["kind"],
    id: string,
    currentName: string,
    nextName: string,
  ) => Promise<void>;
  setClipboard: Dispatch<SetStateAction<ClipboardItem | null>>;
  scope: LibraryScope;
  setMoveError: Dispatch<SetStateAction<string>>;
  setMoveTarget: Dispatch<SetStateAction<MoveTarget | null>>;
  deleteItem: (kind: "asset" | "prompt", id: string) => Promise<void>;
}

export function renderLibraryPrompts({
  itemFilter,
  visiblePrompts,
  selectedNode,
  selection,
  clipboard,
  inlineEdit,
  applyingPrompt,
  deleting,
  setSelection,
  beginDrag,
  setPromptDetail,
  applyPrompt,
  setInlineEdit,
  commitRename,
  setClipboard,
  scope,
  setMoveError,
  setMoveTarget,
  deleteItem,
}: RenderLibraryPromptsProps): React.JSX.Element[] | null {
  return itemFilter !== "assets"
    ? visiblePrompts.map((prompt) => {
        const canApply = canApplyPromptToSelected(prompt, selectedNode);
        return (
          <SavedPromptCard
            key={prompt.id}
            prompt={prompt}
            canApplyToSelected={canApply}
            selected={selection?.kind === "prompt" && selection.id === prompt.id}
            cut={clipboard?.kind === "prompt" && clipboard.id === prompt.id}
            renaming={
              inlineEdit?.kind === "prompt" &&
              inlineEdit.surface === "grid" &&
              inlineEdit.id === prompt.id
            }
            applying={applyingPrompt === prompt.id}
            deleting={deleting === prompt.id}
            onSelect={() => setSelection({ kind: "prompt", id: prompt.id })}
            onBeginDrag={(event) => beginDrag({ kind: "prompt", prompt }, event)}
            onOpen={() => setPromptDetail(prompt)}
            onApply={() => void applyPrompt(prompt, canApply ? selectedNode?.nodeID : undefined)}
            onStartRename={() =>
              setInlineEdit({
                kind: "prompt",
                id: prompt.id,
                name: prompt.name,
                surface: "grid",
              })
            }
            onCommitRename={(nextName) =>
              void commitRename("prompt", prompt.id, prompt.name, nextName)
            }
            onCancelRename={() => setInlineEdit(null)}
            onCut={() =>
              setClipboard({
                kind: "prompt",
                id: prompt.id,
                name: prompt.name,
                scope,
                folderID: prompt.folder_id ?? "",
              })
            }
            onMove={() => {
              setMoveError("");
              setMoveTarget({
                kind: "prompt",
                id: prompt.id,
                name: prompt.name,
                currentFolderID: prompt.folder_id ?? "",
              });
            }}
            onDelete={() => void deleteItem("prompt", prompt.id)}
          />
        );
      })
    : null;
}

interface RenderLibraryAssetsProps {
  itemFilter: ItemFilter;
  visibleAssetItems: AssetItem[];
  selection: SelectionState | null;
  clipboard: ClipboardItem | null;
  inlineEdit: InlineEditState | null;
  deleting: string;
  addingItemID: string;
  setSelection: Dispatch<SetStateAction<SelectionState | null>>;
  beginDrag: (payload: DragPayload, event: React.PointerEvent<HTMLElement>) => void;
  setTextPreview: Dispatch<SetStateAction<AssetItem | null>>;
  onPreviewLibraryItem: (item: AssetItem) => void;
  addAssetItemToCanvas: (item: AssetItem) => Promise<void>;
  setInlineEdit: Dispatch<SetStateAction<InlineEditState | null>>;
  commitRename: (
    kind: InlineEditState["kind"],
    id: string,
    currentName: string,
    nextName: string,
  ) => Promise<void>;
  setClipboard: Dispatch<SetStateAction<ClipboardItem | null>>;
  scope: LibraryScope;
  setMoveError: Dispatch<SetStateAction<string>>;
  setMoveTarget: Dispatch<SetStateAction<MoveTarget | null>>;
  deleteItem: (kind: "asset" | "prompt", id: string) => Promise<void>;
}

export function renderLibraryAssets({
  itemFilter,
  visibleAssetItems,
  selection,
  clipboard,
  inlineEdit,
  deleting,
  addingItemID,
  setSelection,
  beginDrag,
  setTextPreview,
  onPreviewLibraryItem,
  addAssetItemToCanvas,
  setInlineEdit,
  commitRename,
  setClipboard,
  scope,
  setMoveError,
  setMoveTarget,
  deleteItem,
}: RenderLibraryAssetsProps): React.JSX.Element[] | null {
  return itemFilter !== "prompts"
    ? visibleAssetItems.map((item) => (
        <LibraryAssetItemCard
          key={item.id}
          item={item}
          selected={selection?.kind === "asset" && selection.id === item.id}
          cut={clipboard?.kind === "asset" && clipboard.id === item.id}
          renaming={
            inlineEdit?.kind === "asset" &&
            inlineEdit.surface === "grid" &&
            inlineEdit.id === item.id
          }
          deleting={deleting === item.id}
          adding={addingItemID === item.id}
          onSelect={() => setSelection({ kind: "asset", id: item.id })}
          onBeginDrag={(event) => beginDrag({ kind: "library-item", item }, event)}
          onPreview={() =>
            item.kind === "text" ? setTextPreview(item) : onPreviewLibraryItem(item)
          }
          onAddToCanvas={() => void addAssetItemToCanvas(item)}
          onStartRename={() =>
            setInlineEdit({
              kind: "asset",
              id: item.id,
              name: item.name,
              surface: "grid",
            })
          }
          onCommitRename={(nextName) => void commitRename("asset", item.id, item.name, nextName)}
          onCancelRename={() => setInlineEdit(null)}
          onCut={() =>
            setClipboard({
              kind: "asset",
              id: item.id,
              name: item.name,
              scope,
              folderID: item.folder_id ?? "",
            })
          }
          onMove={() => {
            setMoveError("");
            setMoveTarget({
              kind: "asset",
              id: item.id,
              name: item.name,
              currentFolderID: item.folder_id ?? "",
            });
          }}
          onDelete={() => void deleteItem("asset", item.id)}
        />
      ))
    : null;
}

interface RenderLibraryFoldersProps {
  libraryLoading: boolean;
  showFoldersGrid: boolean;
  childFolders: Folder[];
  snapshot: LibrarySnapshot;
  selection: SelectionState | null;
  dropTargetFolderID: string | null;
  inlineEdit: InlineEditState | null;
  deleting: string;
  setSelection: Dispatch<SetStateAction<SelectionState | null>>;
  setFolderFilter: Dispatch<SetStateAction<string>>;
  beginDrag: (payload: DragPayload, event: React.PointerEvent<HTMLElement>) => void;
  setInlineEdit: Dispatch<SetStateAction<InlineEditState | null>>;
  commitRename: (
    kind: InlineEditState["kind"],
    id: string,
    currentName: string,
    nextName: string,
  ) => Promise<void>;
  setMoveError: Dispatch<SetStateAction<string>>;
  setMoveTarget: Dispatch<SetStateAction<MoveTarget | null>>;
  deleteFolder: (folderID: string) => Promise<void>;
  showCreateCard: boolean;
  commitCreateFolder: (name: string) => Promise<void>;
  setCreatingFolderParent: Dispatch<SetStateAction<string | null>>;
}

export function renderLibraryFolders({
  libraryLoading,
  showFoldersGrid,
  childFolders,
  snapshot,
  selection,
  dropTargetFolderID,
  inlineEdit,
  deleting,
  setSelection,
  setFolderFilter,
  beginDrag,
  setInlineEdit,
  commitRename,
  setMoveError,
  setMoveTarget,
  deleteFolder,
  showCreateCard,
  commitCreateFolder,
  setCreatingFolderParent,
}: RenderLibraryFoldersProps): React.JSX.Element | null {
  return !libraryLoading && showFoldersGrid ? (
    <div className="library-folders-grid">
      {childFolders.map((folder) => (
        <LibraryFolderCard
          key={folder.id}
          folder={folder}
          itemCount={directFolderCount(folder.id, snapshot.asset_items, snapshot.prompts)}
          selected={selection?.kind === "folder" && selection.id === folder.id}
          dropActive={dropTargetFolderID === folder.id}
          renaming={
            inlineEdit?.kind === "folder" &&
            inlineEdit.surface === "grid" &&
            inlineEdit.id === folder.id
          }
          deleting={deleting === folder.id}
          onSelect={() => setSelection({ kind: "folder", id: folder.id })}
          onOpen={() => {
            setFolderFilter(folder.id);
            setSelection(null);
          }}
          onBeginDrag={(event) => beginDrag({ kind: "folder", folder }, event)}
          onStartRename={() =>
            setInlineEdit({
              kind: "folder",
              id: folder.id,
              name: folder.name,
              surface: "grid",
            })
          }
          onCommitRename={(nextName) =>
            void commitRename("folder", folder.id, folder.name, nextName)
          }
          onCancelRename={() => setInlineEdit(null)}
          onMove={() => {
            setMoveError("");
            setMoveTarget({
              kind: "folder",
              id: folder.id,
              name: folder.name,
              currentFolderID: folder.parent_id ?? "",
            });
          }}
          onDelete={() => void deleteFolder(folder.id)}
        />
      ))}
      {showCreateCard ? (
        <article className="library-folder-card is-creating">
          <span className="library-folder-card-icon" aria-hidden="true">
            <FolderIcon size={16} />
          </span>
          <div className="library-folder-card-copy">
            <InlineNameInput
              className="library-inline-input"
              initialValue=""
              placeholder="新建文件夹"
              testID="library-create-folder-input"
              ariaLabel="新建文件夹名称"
              onCommit={(nextName) => void commitCreateFolder(nextName)}
              onCancel={() => setCreatingFolderParent(null)}
            />
            <span>0 项</span>
          </div>
        </article>
      ) : null}
    </div>
  ) : null;
}
