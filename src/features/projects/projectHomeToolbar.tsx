import type { Dispatch, SetStateAction } from "react";
import { type FormEvent } from "react";
import { ArrowUpDown, LoaderCircle, Plus, Search, Settings, XIcon } from "@/components/ui/icons";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { InputWell } from "@/components/ui/input-well";
import { Select, SelectContent, SelectItem, SelectTrigger } from "@/components/ui/select";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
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
      className="h-9 shrink-0 gap-1.5 border border-border-subtle bg-panel px-3 text-xs font-medium text-ink-secondary shadow-none hover:not-disabled:border-border-strong hover:not-disabled:bg-well hover:not-disabled:text-ink-primary"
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
        size="compact"
        data-testid="create-project-dialog"
        onKeyDown={(event) => {
          if (event.key === "Escape" && creating) {
            event.preventDefault();
            event.stopPropagation();
          }
        }}
      >
        <form className="grid gap-3.5" onSubmit={createProject}>
          <DialogHeader
            className="items-center"
            closeLabel={messages.projectsCreateCloseAriaLabel()}
            closeDisabled={creating}
            onClose={() => setCreateOpen(false)}
          >
            <DialogTitle className="m-0 text-[15px] leading-[1.35] font-semibold tracking-[-0.01em] text-ink-primary">
              {messages.projectsNewProject()}
            </DialogTitle>
          </DialogHeader>
          <InputWell
            data-testid="create-project-input"
            radius="sm"
            className="h-10 text-[13px]"
            value={name}
            onChange={(event) => setName(event.target.value)}
            placeholder={messages.projectsNamePlaceholder()}
            aria-label={messages.projectsNameAriaLabel()}
            maxLength={120}
            autoFocus
          />
          {error && createOpen ? (
            <p
              className="m-0 rounded-sm border border-status-failed-border bg-status-failed-soft px-2.5 py-2 text-xs leading-normal text-status-failed"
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
    <header className="mb-6 flex min-w-0 items-center justify-between gap-3 max-[900px]:gap-2.5 max-[760px]:mb-4 max-[760px]:flex-wrap">
      <div className="flex flex-none items-center gap-2.5">
        <span
          className="grid size-6 place-items-center rounded-xs border border-border-strong bg-panel text-ink-primary"
          aria-hidden="true"
        >
          <svg width="13" height="13" viewBox="0 0 14 14" fill="none">
            <rect
              x="1.5"
              y="1.5"
              width="11"
              height="11"
              rx="2"
              stroke="currentColor"
              strokeWidth="1.35"
            />
            <rect
              x="4.5"
              y="4.5"
              width="5"
              height="5"
              rx="0.75"
              fill="currentColor"
              fillOpacity="0.88"
            />
          </svg>
        </span>
        <span className="text-[15px] font-semibold tracking-[-0.01em] whitespace-nowrap text-ink-primary">
          Kurobako
        </span>
      </div>
      <search
        className="relative ml-auto flex max-w-[260px] min-w-[160px] flex-1 items-center max-[760px]:order-3 max-[760px]:ml-0 max-[760px]:w-full max-[760px]:max-w-none max-[760px]:min-w-0"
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
          className="h-9 w-full border-border-subtle bg-input pr-1.5 pl-3 text-xs hover:border-border-strong hover:bg-input-hover focus-within:border-border-emphasis focus-within:bg-input"
          inputClassName="[&::-webkit-search-cancel-button]:hidden"
          leading={
            <span className="flex cursor-text items-center text-ink-muted" aria-hidden="true">
              <Search className="shrink-0" size={14} aria-hidden="true" />
            </span>
          }
          trailing={
            searchQuery ? (
              <Tooltip>
                <TooltipTrigger
                  delay={300}
                  render={
                    <button
                      className="grid size-6 shrink-0 cursor-pointer place-items-center rounded-pill border-0 bg-transparent p-0 text-ink-muted transition-[background-color,color,transform] duration-150 ease-optical hover:bg-interactive-hover hover:text-ink-primary active:scale-[0.94]"
                      data-testid="project-search-clear"
                      type="button"
                      aria-label={messages.projectsClearSearchAriaLabel()}
                      onClick={clearSearch}
                    >
                      <XIcon size={13} />
                    </button>
                  }
                />
                <TooltipContent side="bottom" sideOffset={6}>
                  {messages.projectsClearSearch()}
                </TooltipContent>
              </Tooltip>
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
      <div className="flex flex-none flex-wrap items-center gap-2 max-[900px]:gap-1.5 max-[760px]:max-w-full">
        <Select<ProjectSortMode>
          value={sortMode}
          onValueChange={(nextValue) => {
            if (nextValue !== null) setSortMode(nextValue);
          }}
        >
          <SelectTrigger
            shape="pill"
            className="h-9! min-h-0! shrink-0 gap-1.5 border-border-subtle! bg-panel! px-3 text-xs font-medium whitespace-nowrap text-ink-secondary shadow-none! hover:not-disabled:border-border-strong! hover:not-disabled:bg-well! hover:not-disabled:text-ink-primary!"
            data-testid="project-sort-trigger"
            aria-label={messages.projectsSortLabel()}
          >
            <span className="inline-flex min-w-0 items-center gap-1.5">
              <ArrowUpDown className="shrink-0" size={14} aria-hidden="true" />
              <span className="inline-grid min-w-0 items-center text-left">
                <span className="col-start-1 row-start-1 truncate">
                  {projectSortLabel(messages, sortMode)}
                </span>
                {PROJECT_SORT_MODES.map((mode) => (
                  <span
                    key={mode}
                    aria-hidden="true"
                    data-sizer={projectSortLabel(messages, mode)}
                    className="pointer-events-none invisible col-start-1 row-start-1 h-0 overflow-hidden whitespace-nowrap select-none before:content-[attr(data-sizer)]"
                  />
                ))}
              </span>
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
          className="h-9 shrink-0 gap-1.5 px-3.5"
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
