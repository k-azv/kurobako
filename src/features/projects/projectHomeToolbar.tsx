import type { Dispatch, SetStateAction } from "react";
import { type FormEvent } from "react";
import { ArrowUpDown, LoaderCircle, Plus, Search, Settings, XIcon } from "@/components/ui/icons";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogTitle } from "@/components/ui/dialog";
import { InputWell } from "@/components/ui/input-well";
import { Select, SelectContent, SelectItem, SelectTrigger } from "@/components/ui/select";
import { useSettingsModalActions } from "@/components/shared/settingsModalContext";
import { useLocale } from "@/lib/i18n";
import { PROJECT_SORT_MODES, type ProjectSortMode } from "./projectListModel";

type ActiveMessages = ReturnType<typeof useLocale>["messages"];

function projectSortLabel(messages: ActiveMessages, mode: ProjectSortMode): string {
  switch (mode) {
    case "updated":
      return messages.projectsSortUpdated();
    case "created":
      return messages.projectsSortCreated();
    case "name":
      return messages.projectsSortName();
  }
}

function ProjectSettingsButton() {
  const { openSettings } = useSettingsModalActions();
  const { messages } = useLocale();
  return (
    <Button
      className="shrink-0 gap-1.5 bg-interactive-rest! text-ink-secondary! shadow-none! hover:bg-interactive-active! hover:text-ink-primary!"
      data-testid="open-settings-button"
      type="button"
      variant="secondary"
      size="md"
      onClick={() => openSettings({ section: "general" })}
    >
      <Settings size={14} aria-hidden="true" />
      {messages.settingsTitle()}
    </Button>
  );
}

interface RenderProjectCreateDialogProps {
  createOpen: boolean;
  setCreateOpen: Dispatch<SetStateAction<boolean>>;
  createProject: (event: FormEvent) => Promise<void>;
  name: string;
  setName: Dispatch<SetStateAction<string>>;
  error: string;
  creating: boolean;
  messages: ActiveMessages;
}

export function renderProjectCreateDialog({
  createOpen,
  setCreateOpen,
  createProject,
  name,
  setName,
  error,
  creating,
  messages,
}: RenderProjectCreateDialogProps): React.JSX.Element {
  return (
    <Dialog
      open={createOpen}
      onOpenChange={(next) => {
        if (!next && creating) return;
        setCreateOpen(next);
      }}
    >
      <DialogContent
        className="w-[min(400px,calc(100vw-32px))]! rounded-xl! p-[18px]!"
        data-testid="create-project-dialog"
        onKeyDown={(event) => {
          if (event.key === "Escape" && creating) {
            event.preventDefault();
            event.stopPropagation();
          }
        }}
      >
        <form className="grid gap-3" onSubmit={createProject}>
          <header className="flex items-center justify-between gap-3">
            <DialogTitle className="m-0 text-[15px] font-semibold">
              {messages.projectsNewProject()}
            </DialogTitle>
            <Button
              className="size-[27px]! flex-none bg-interactive-rest! p-0! text-ink-secondary! hover:bg-interactive-active! hover:text-ink-primary!"
              type="button"
              variant="icon"
              size="sm"
              aria-label={messages.projectsCreateCloseAriaLabel()}
              title={messages.sharedActionClose()}
              disabled={creating}
              onClick={() => setCreateOpen(false)}
            >
              <XIcon size={15} />
            </Button>
          </header>
          <InputWell
            data-testid="create-project-input"
            radius="lg"
            className="h-[42px] text-[13px]"
            value={name}
            onChange={(event) => setName(event.target.value)}
            placeholder={messages.projectsNamePlaceholder()}
            aria-label={messages.projectsNameAriaLabel()}
            maxLength={120}
            autoFocus
          />
          {error && createOpen ? (
            <p
              className="m-0 rounded-sm bg-status-failed-soft px-2.5 py-2 text-xs leading-normal text-status-failed"
              role="alert"
            >
              {error}
            </p>
          ) : null}
          <Button
            className="w-full"
            data-testid="create-project-submit"
            type="submit"
            variant="primary"
            size="lg"
            disabled={creating || !name.trim()}
          >
            {creating ? <LoaderCircle className="spin" size={16} /> : <Plus size={15} />}
            {messages.projectsCreateSubmit()}
          </Button>
        </form>
      </DialogContent>
    </Dialog>
  );
}

interface RenderProjectHeaderProps {
  beginCreate: () => void;
  searchQuery: string;
  setSearchQuery: (value: string) => void;
  clearSearch: () => void;
  searchInputRef: React.RefObject<HTMLInputElement | null>;
  sortMode: ProjectSortMode;
  setSortMode: (mode: ProjectSortMode) => void;
  messages: ActiveMessages;
}

export function renderProjectHeader({
  beginCreate,
  searchQuery,
  setSearchQuery,
  clearSearch,
  searchInputRef,
  sortMode,
  setSortMode,
  messages,
}: RenderProjectHeaderProps): React.JSX.Element {
  return (
    <header className="mb-[21px] flex min-w-0 items-center justify-between gap-4 max-[760px]:mb-[18px] max-[760px]:flex-wrap">
      <span className="flex-none text-[15px] font-semibold tracking-[0.02em] whitespace-nowrap text-ink-primary">
        Kurobako
      </span>
      <search
        className="relative ml-auto flex max-w-[250px] min-w-0 flex-1 items-center max-[760px]:order-3 max-[760px]:ml-0 max-[760px]:w-full max-[760px]:max-w-none"
        aria-label={messages.projectsSearchLabel()}
      >
        <label className="sr-only" htmlFor="project-search-input">
          {messages.projectsSearchLabel()}
        </label>
        <InputWell
          ref={searchInputRef}
          id="project-search-input"
          data-testid="project-search-input"
          name="project-search"
          type="search"
          radius="pill"
          className="h-[34px] w-full border-transparent bg-interactive-rest pr-1.5 pl-3 text-xs shadow-rim-subtle hover:bg-interactive-hover focus-within:border-border-strong focus-within:bg-input"
          inputClassName="[&::-webkit-search-cancel-button]:hidden"
          leading={
            <span className="flex cursor-text items-center text-ink-muted" aria-hidden="true">
              <Search className="shrink-0" size={14} aria-hidden="true" />
            </span>
          }
          trailing={
            searchQuery ? (
              <button
                className="grid size-[25px] shrink-0 cursor-pointer place-items-center rounded-full border-0 bg-transparent p-0 text-ink-muted transition-[background-color,color] duration-150 ease-optical hover:bg-interactive-hover hover:text-ink-primary"
                data-testid="project-search-clear"
                type="button"
                aria-label={messages.projectsClearSearchAriaLabel()}
                title={messages.projectsClearSearch()}
                onClick={clearSearch}
              >
                <XIcon size={13} />
              </button>
            ) : undefined
          }
          value={searchQuery}
          placeholder={messages.projectsSearchPlaceholder()}
          autoComplete="off"
          onChange={(event) => setSearchQuery(event.target.value)}
          onKeyDown={(event) => {
            if (event.key !== "Escape" || !searchQuery) return;
            event.preventDefault();
            clearSearch();
          }}
        />
      </search>
      <div className="flex flex-none flex-wrap items-center gap-2 max-[760px]:max-w-full">
        <Select<ProjectSortMode>
          value={sortMode}
          onValueChange={(nextValue) => {
            if (nextValue !== null) setSortMode(nextValue);
          }}
        >
          <SelectTrigger
            className="h-[34px]! min-h-0! shrink-0 gap-1.5 border-transparent! bg-interactive-rest! px-3.5 text-xs font-medium whitespace-nowrap text-ink-secondary shadow-none! hover:border-transparent! hover:bg-interactive-active! hover:text-ink-primary!"
            data-testid="project-sort-trigger"
            aria-label={messages.projectsSortLabel()}
          >
            <span className="inline-flex min-w-0 items-center gap-1.5">
              <ArrowUpDown className="shrink-0" size={14} aria-hidden="true" />
              <span className="truncate">{projectSortLabel(messages, sortMode)}</span>
            </span>
          </SelectTrigger>
          <SelectContent
            align="end"
            side="bottom"
            sideOffset={6}
            alignItemWithTrigger={false}
            className="w-[170px]"
            data-testid="project-sort-popup"
          >
            {PROJECT_SORT_MODES.map((mode) => (
              <SelectItem key={mode} value={mode} data-testid={`project-sort-option-${mode}`}>
                {projectSortLabel(messages, mode)}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
        <ProjectSettingsButton />
        <Button
          className="shrink-0 gap-1.5 px-3"
          data-testid="new-project-button"
          type="button"
          variant="primary"
          size="md"
          onClick={beginCreate}
        >
          <Plus size={14} aria-hidden="true" />
          {messages.projectsNewProject()}
        </Button>
      </div>
    </header>
  );
}
