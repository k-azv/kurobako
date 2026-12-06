import type { Dispatch, SetStateAction } from "react";
import { type FormEvent } from "react";
import { LoaderCircle, Plus, Search, Server, XIcon } from "@/components/ui/icons";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogTitle } from "@/components/ui/dialog";
import { useProviderManagerActions } from "@/features/providers/ProviderManagerContext";

function ProjectProviderButton() {
  const { openProviderManager } = useProviderManagerActions();
  return (
    <button
      className="project-provider-trigger"
      data-testid="open-providers-button"
      type="button"
      onClick={() => openProviderManager()}
    >
      <Server size={14} />
      服务商
    </button>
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
      <DialogContent className="project-create-dialog" data-testid="create-project-dialog">
        <form className="project-create-form" onSubmit={createProject}>
          <header className="project-create-header">
            <DialogTitle>新建项目</DialogTitle>
            <button
              className="project-create-close"
              type="button"
              aria-label="关闭新建项目"
              title="关闭"
              onClick={() => setCreateOpen(false)}
            >
              <XIcon size={15} />
            </button>
          </header>
          <input
            data-testid="create-project-input"
            value={name}
            onChange={(event) => setName(event.target.value)}
            placeholder="项目名称"
            aria-label="项目名称"
            maxLength={120}
            autoFocus
          />
          {error && createOpen ? <p className="project-create-error">{error}</p> : null}
          <Button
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
    <header className="project-list-header">
      <span className="project-list-brand">Kurobako</span>
      <search className="project-search" aria-label="搜索项目">
        <label className="sr-only" htmlFor="project-search-input">
          搜索项目
        </label>
        <Search className="project-search-icon" size={14} aria-hidden="true" />
        <input
          ref={searchInputRef}
          id="project-search-input"
          data-testid="project-search-input"
          name="project-search"
          type="search"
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
        {searchQuery ? (
          <button
            className="project-search-clear"
            data-testid="project-search-clear"
            type="button"
            aria-label="清空项目搜索"
            title="清空搜索"
            onClick={clearSearch}
          >
            <XIcon size={13} />
          </button>
        ) : null}
      </search>
      <div className="project-list-actions">
        <ProjectProviderButton />
        <Button
          className="project-create-trigger"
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
