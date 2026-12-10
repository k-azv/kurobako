import type { Dispatch, SetStateAction } from "react";
import { type FormEvent } from "react";
import { LoaderCircle, Plus, Search, Server, XIcon } from "@/components/ui/icons";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogTitle } from "@/components/ui/dialog";
import { InputWell } from "@/components/ui/input-well";
import { useProviderManagerActions } from "@/components/shared/providerManagerContext";

function ProjectProviderButton() {
  const { openProviderManager } = useProviderManagerActions();
  return (
    <Button
      className="h-[33px]! gap-1.5! bg-interactive-rest! px-3.5! text-xs! font-medium! text-ink-secondary! shadow-none! hover:bg-interactive-active! hover:text-ink-primary!"
      data-testid="open-providers-button"
      type="button"
      variant="secondary"
      size="md"
      onClick={() => openProviderManager()}
    >
      <Server size={14} />
      服务商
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
}

export function renderProjectCreateDialog({
  createOpen,
  setCreateOpen,
  createProject,
  name,
  setName,
  error,
  creating,
}: RenderProjectCreateDialogProps): React.JSX.Element {
  return (
    <Dialog open={createOpen} onOpenChange={setCreateOpen}>
      <DialogContent
        className="w-[min(400px,calc(100vw-32px))]! rounded-xl! p-[18px]!"
        data-testid="create-project-dialog"
      >
        <form className="grid gap-3" onSubmit={createProject}>
          <header className="flex items-center justify-between gap-3">
            <DialogTitle className="m-0 text-[15px] font-semibold">新建项目</DialogTitle>
            <Button
              className="size-[27px]! bg-interactive-rest! p-0! text-ink-secondary! hover:bg-interactive-active! hover:text-ink-primary!"
              type="button"
              variant="icon"
              size="sm"
              aria-label="关闭新建项目"
              title="关闭"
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
            placeholder="项目名称"
            aria-label="项目名称"
            maxLength={120}
            autoFocus
          />
          {error && createOpen ? (
            <p className="m-0 text-[11px] leading-normal text-status-failed">{error}</p>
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
            创建项目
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
}

export function renderProjectHeader({
  beginCreate,
  searchQuery,
  setSearchQuery,
  clearSearch,
  searchInputRef,
}: RenderProjectHeaderProps): React.JSX.Element {
  return (
    <header className="mb-[22px] flex items-center justify-between gap-4 max-[760px]:mb-[18px] max-[760px]:flex-wrap">
      <span className="text-[15px] font-semibold tracking-[0.02em] text-ink-primary">Kurobako</span>
      <search
        className="relative ml-auto flex w-[min(250px,100%)] min-w-[150px] items-center max-[760px]:order-3 max-[760px]:ml-0 max-[760px]:w-full max-[760px]:min-w-0"
        aria-label="搜索项目"
      >
        <label className="sr-only" htmlFor="project-search-input">
          搜索项目
        </label>
        <InputWell
          ref={searchInputRef}
          id="project-search-input"
          data-testid="project-search-input"
          name="project-search"
          type="search"
          radius="pill"
          className="h-[33px] w-full border-transparent bg-interactive-rest pr-1.5 pl-3 text-xs shadow-rim-subtle hover:bg-interactive-hover focus-within:border-border-strong focus-within:bg-input"
          inputClassName="[&::-webkit-search-cancel-button]:hidden"
          leading={
            <label
              htmlFor="project-search-input"
              className="flex cursor-text items-center text-ink-muted"
              aria-hidden="true"
            >
              <Search className="shrink-0" size={14} aria-hidden="true" />
            </label>
          }
          trailing={
            searchQuery ? (
              <button
                className="grid size-[25px] shrink-0 cursor-pointer place-items-center rounded-full border-0 bg-transparent p-0 text-ink-muted transition-[background-color,color] duration-150 ease-optical hover:bg-interactive-hover hover:text-ink-primary"
                data-testid="project-search-clear"
                type="button"
                aria-label="清空项目搜索"
                title="清空搜索"
                onClick={clearSearch}
              >
                <XIcon size={13} />
              </button>
            ) : undefined
          }
          value={searchQuery}
          placeholder="搜索项目名称"
          autoComplete="off"
          onChange={(event) => setSearchQuery(event.target.value)}
          onKeyDown={(event) => {
            if (event.key !== "Escape" || !searchQuery) return;
            event.preventDefault();
            clearSearch();
          }}
        />
      </search>
      <div className="flex items-center gap-2">
        <ProjectProviderButton />
        <Button
          className="h-[33px]! gap-1! px-[11px]! text-[11px]! [&_svg]:size-[13px]"
          data-testid="new-project-button"
          type="button"
          variant="primary"
          size="lg"
          onClick={beginCreate}
        >
          <Plus size={15} />
          新建项目
        </Button>
      </div>
    </header>
  );
}
