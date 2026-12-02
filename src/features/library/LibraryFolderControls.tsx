import type { Dispatch, SetStateAction } from "react";
import { useEffect, useMemo, useState, type ReactElement } from "react";
import {
  Check,
  Folder as FolderIcon,
  FolderPlus,
  LoaderCircle,
  XIcon,
} from "@/components/ui/icons";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { translateLibraryError } from "@/lib/errorMessages";
import type { Folder } from "@/mygo";
import { flattenFolders, folderBreadcrumbPath } from "./libraryTree";
import type { SaveLibraryScope } from "./libraryTypes";

const ROOT_FOLDER_VALUE = "__root__";

export interface FolderMoveDialogProps {
  open: boolean;
  title: string;
  targetName: string;
  folders: Folder[];
  excludedFolderIDs?: Set<string>;
  currentFolderID: string;
  busy?: boolean;
  error?: string;
  onOpenChange: (open: boolean) => void;
  onConfirm: (folderID: string) => Promise<void>;
}

export function FolderMoveDialog({
  open,
  title,
  targetName,
  folders,
  excludedFolderIDs,
  currentFolderID,
  busy = false,
  error = "",
  onOpenChange,
  onConfirm,
}: FolderMoveDialogProps): ReactElement {
  const [selectedFolderID, setSelectedFolderID] = useState(currentFolderID);

  useEffect(() => {
    if (!open) return;
    setSelectedFolderID(currentFolderID);
  }, [currentFolderID, open]);

  const options = useMemo(
    () =>
      flattenFolders(
        excludedFolderIDs ? folders.filter((folder) => !excludedFolderIDs.has(folder.id)) : folders,
      ),
    [excludedFolderIDs, folders],
  );

  const handleOptionDoubleClick = (targetFolderID: string) => {
    if (busy || targetFolderID === currentFolderID) return;
    void onConfirm(targetFolderID);
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        className="library-form-dialog library-move-dialog"
        data-testid="library-move-dialog"
        onKeyDown={(event) => {
          if (event.key === "Escape") {
            event.preventDefault();
            event.stopPropagation();
            onOpenChange(false);
          }
        }}
      >
        <header className="library-form-header">
          <div>
            <DialogTitle>{title}</DialogTitle>
            <DialogDescription>为「{targetName}」选择目标位置</DialogDescription>
          </div>
          <button type="button" aria-label="关闭移动窗口" onClick={() => onOpenChange(false)}>
            <XIcon size={16} />
          </button>
        </header>
        <div className="library-move-list" role="listbox" aria-label="目标文件夹">
          <button
            type="button"
            role="option"
            aria-selected={selectedFolderID === ""}
            className={`library-move-option${selectedFolderID === "" ? " is-selected" : ""}`}
            data-testid="library-move-option-root"
            onClick={() => setSelectedFolderID("")}
            onDoubleClick={() => handleOptionDoubleClick("")}
          >
            <FolderIcon size={14} />
            <span>根目录</span>
            {currentFolderID === "" ? <small>当前位置</small> : null}
          </button>
          {options.map(({ folder, depth }) => (
            <button
              key={folder.id}
              type="button"
              role="option"
              aria-selected={selectedFolderID === folder.id}
              className={`library-move-option${
                selectedFolderID === folder.id ? " is-selected" : ""
              }`}
              data-testid={`library-move-option-${folder.id}`}
              style={{ paddingLeft: `${12 + depth * 16}px` }}
              onClick={() => setSelectedFolderID(folder.id)}
              onDoubleClick={() => handleOptionDoubleClick(folder.id)}
            >
              <FolderIcon size={14} />
              <span>{folder.name}</span>
              {currentFolderID === folder.id ? <small>当前位置</small> : null}
            </button>
          ))}
        </div>
        {error ? (
          <p className="library-form-error" role="alert">
            {error}
          </p>
        ) : null}
        <div className="library-form-actions">
          <button type="button" onClick={() => onOpenChange(false)}>
            取消
          </button>
          <button
            className="is-primary"
            type="button"
            data-testid="library-move-confirm"
            disabled={busy || selectedFolderID === currentFolderID}
            onClick={() => void onConfirm(selectedFolderID)}
          >
            {busy ? <LoaderCircle className="spin" size={14} /> : null}
            确认移动
          </button>
        </div>
      </DialogContent>
    </Dialog>
  );
}

export interface ScopeSwitchProps {
  prefix: string;
  scope: SaveLibraryScope;
  onChange: (scope: SaveLibraryScope) => void;
}

export function ScopeSwitch({ prefix, scope, onChange }: ScopeSwitchProps): ReactElement {
  return (
    <div className="library-scope-switch" aria-label="保存范围">
      <button
        type="button"
        aria-pressed={scope === "project"}
        data-testid={`${prefix}-scope-project`}
        onClick={() => onChange("project")}
      >
        项目资源库
      </button>
      <button
        type="button"
        aria-pressed={scope === "global"}
        data-testid={`${prefix}-scope-global`}
        onClick={() => onChange("global")}
      >
        全局资源库
      </button>
    </div>
  );
}

export interface FolderSelectProps {
  testID: string;
  folders: Folder[];
  value: string;
  onChange: (folderID: string) => void;
  onCreateFolder?: (name: string) => Promise<void>;
  label?: string;
}

export function FolderSelect({
  testID,
  folders,
  value,
  onChange,
  onCreateFolder,
  label = "文件夹",
}: FolderSelectProps): ReactElement {
  const [creating, setCreating] = useState(false);
  const [newName, setNewName] = useState("");
  const [creatingBusy, setCreatingBusy] = useState(false);
  const [createError, setCreateError] = useState("");

  const options = useMemo(() => flattenFolders(folders), [folders]);
  const labelMap = useMemo(() => {
    const entries = new Map<string, string>([[ROOT_FOLDER_VALUE, "根目录"]]);
    for (const { folder } of options) {
      entries.set(folder.id, folderBreadcrumbPath(folders, folder.id));
    }
    return entries;
  }, [folders, options]);

  const selectItems = useMemo(
    () => [
      { value: ROOT_FOLDER_VALUE, label: "根目录" },
      ...options.map(({ folder }) => ({
        value: folder.id,
        label: folderBreadcrumbPath(folders, folder.id),
      })),
    ],
    [folders, options],
  );

  const commitInlineFolder = async () => {
    const trimmed = newName.trim();
    if (!trimmed || !onCreateFolder || creatingBusy) return;
    setCreatingBusy(true);
    setCreateError("");
    try {
      await onCreateFolder(trimmed);
      setNewName("");
      setCreating(false);
    } catch (cause) {
      setCreateError(translateLibraryError(cause));
    } finally {
      setCreatingBusy(false);
    }
  };

  return (
    <div className="library-form-field">
      <div className="library-folder-field-head">
        <span>{label}</span>
        {onCreateFolder && !creating ? (
          <button
            type="button"
            className="library-inline-create-trigger"
            data-testid={`${testID}-create-toggle`}
            onClick={() => {
              setCreateError("");
              setNewName("");
              setCreating(true);
            }}
          >
            <FolderPlus size={12} />
            <span>新建文件夹</span>
          </button>
        ) : null}
      </div>
      <Select
        items={selectItems}
        value={value || ROOT_FOLDER_VALUE}
        onValueChange={(nextValue) => {
          if (typeof nextValue === "string") {
            onChange(nextValue === ROOT_FOLDER_VALUE ? "" : nextValue);
          }
        }}
      >
        <SelectTrigger type="button" className="library-folder-select-trigger" data-testid={testID}>
          <SelectValue>
            {(current) => labelMap.get(String(current ?? ROOT_FOLDER_VALUE)) ?? "根目录"}
          </SelectValue>
        </SelectTrigger>
        <SelectContent>
          <SelectItem value={ROOT_FOLDER_VALUE} data-testid={`${testID}-option-root`}>
            根目录
          </SelectItem>
          {options.map(({ folder, depth }) => (
            <SelectItem
              key={folder.id}
              value={folder.id}
              data-testid={`${testID}-option-${folder.id}`}
            >
              {depth > 0 ? `${"· ".repeat(depth)}${folder.name}` : folder.name}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
      {renderInlineFolderCreate({
        creating,
        testID,
        value,
        labelMap,
        newName,
        setNewName,
        setCreating,
        setCreateError,
        commitInlineFolder,
        creatingBusy,
      })}
      {createError ? (
        <p className="library-form-error" role="alert">
          {createError}
        </p>
      ) : null}
    </div>
  );
}

export function formatSaveDestination(
  scope: SaveLibraryScope,
  folders: Folder[],
  folderID: string,
): string {
  const scopeLabel = scope === "global" ? "全局资源库" : "项目资源库";
  const folderLabel = folderID ? folderBreadcrumbPath(folders, folderID) : "根目录";
  return `${scopeLabel} · ${folderLabel}`;
}

interface RenderInlineFolderCreateProps {
  creating: boolean;
  testID: string;
  value: string;
  labelMap: Map<string, string>;
  newName: string;
  setNewName: Dispatch<SetStateAction<string>>;
  setCreating: Dispatch<SetStateAction<boolean>>;
  setCreateError: Dispatch<SetStateAction<string>>;
  commitInlineFolder: () => Promise<void>;
  creatingBusy: boolean;
}

function renderInlineFolderCreate({
  creating,
  testID,
  value,
  labelMap,
  newName,
  setNewName,
  setCreating,
  setCreateError,
  commitInlineFolder,
  creatingBusy,
}: RenderInlineFolderCreateProps) {
  return creating ? (
    <div className="library-inline-folder-create">
      <input
        autoFocus
        data-testid={`${testID}-create-input`}
        placeholder={
          value ? `在「${labelMap.get(value) ?? ""}」中新建文件夹` : "在根目录新建文件夹"
        }
        value={newName}
        onChange={(event) => setNewName(event.target.value)}
        onKeyDown={(event) => {
          if (event.nativeEvent.isComposing) return;
          if (event.key === "Escape") {
            event.preventDefault();
            event.stopPropagation();
            setCreating(false);
            setCreateError("");
            return;
          }
          if (event.key === "Enter") {
            event.preventDefault();
            event.stopPropagation();
            void commitInlineFolder();
          }
        }}
      />
      <button
        type="button"
        aria-label="确认新建文件夹"
        data-testid={`${testID}-create-submit`}
        disabled={creatingBusy || !newName.trim()}
        onClick={() => void commitInlineFolder()}
      >
        {creatingBusy ? <LoaderCircle className="spin" size={12} /> : <Check size={12} />}
      </button>
      <button
        type="button"
        aria-label="取消新建文件夹"
        onClick={() => {
          setCreating(false);
          setCreateError("");
        }}
      >
        <XIcon size={12} />
      </button>
    </div>
  ) : null;
}
