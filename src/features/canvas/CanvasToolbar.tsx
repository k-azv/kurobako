import { useRef, useState, type ReactNode } from "react";
import { Button } from "@/components/ui/button";
import { Library, Plus, Upload } from "@/components/ui/icons";
import { Popover, PopoverContent, PopoverTitle, PopoverTrigger } from "@/components/ui/popover";
import { Surface } from "@/components/ui/surface";
import { nodeKinds, type NodeKind } from "@/components/nodeKinds";
import { focusConnectedElement } from "@/lib/focus";
import { useLocale } from "@/lib/i18n";

interface CanvasNodeCreateMenuProps {
  triggerClassName: string;
  triggerContent: ReactNode;
  triggerTestID: string;
  handoffsFocusOnCreate?: boolean;
  onAdd: (kind: NodeKind) => Promise<boolean | void> | boolean | void;
}

function CanvasNodeCreateMenu({
  triggerClassName,
  triggerContent,
  triggerTestID,
  handoffsFocusOnCreate = false,
  onAdd,
}: CanvasNodeCreateMenuProps): React.JSX.Element {
  const { messages } = useLocale();
  const [open, setOpen] = useState(false);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const pickedRef = useRef(false);
  return (
    <Popover
      open={open}
      onOpenChange={(nextOpen) => {
        if (nextOpen) pickedRef.current = false;
        setOpen(nextOpen);
      }}
    >
      <PopoverTrigger
        ref={triggerRef}
        type="button"
        className={triggerClassName}
        data-testid={triggerTestID}
        aria-label={messages.canvasAddNode()}
        title={messages.canvasAddNode()}
      >
        {triggerContent}
      </PopoverTrigger>
      <PopoverContent
        side="right"
        align="start"
        sideOffset={10}
        className="min-w-[156px] p-1.5"
        finalFocus={() => !(handoffsFocusOnCreate && pickedRef.current)}
      >
        <PopoverTitle className="block px-[9px] pt-1.5 pb-[7px] text-[11px] font-semibold text-ink-muted">
          {messages.canvasNewNodeHeading()}
        </PopoverTitle>
        <div className="grid gap-0.5">
          {nodeKinds.map(({ kind, label, Icon }) => (
            <Button
              key={kind}
              variant="ghost"
              className="h-auto w-full justify-start gap-[9px] rounded-xs px-2.5 py-2 text-left text-[11.5px] font-semibold text-ink-secondary hover:bg-interactive-hover hover:text-ink-primary"
              data-testid={`add-${kind}`}
              onClick={() => {
                pickedRef.current = true;
                setOpen(false);
                if (!handoffsFocusOnCreate) {
                  void onAdd(kind);
                  return;
                }
                void Promise.resolve(onAdd(kind))
                  .then((handedOff) => {
                    if (!handedOff) {
                      requestAnimationFrame(() => focusConnectedElement(triggerRef.current));
                    }
                  })
                  .catch(() => {
                    requestAnimationFrame(() => focusConnectedElement(triggerRef.current));
                  });
              }}
            >
              <Icon size={16} />
              <span>{label}</span>
            </Button>
          ))}
        </div>
      </PopoverContent>
    </Popover>
  );
}

export function CanvasToolbar({
  onAdd,
  onImport,
  onOpenLibrary,
}: {
  onAdd: (kind: NodeKind) => void;
  onImport: () => void;
  onOpenLibrary: () => void;
}): React.JSX.Element {
  const { messages } = useLocale();
  return (
    <Surface
      variant="hud"
      radius="pill"
      className="canvas-toolbar absolute top-1/2 left-[18px] z-[45] flex -translate-y-1/2 flex-col gap-1.5 p-[7px]"
      data-testid="canvas-toolbar"
      onPointerDown={(event) => event.stopPropagation()}
      onClick={(event) => event.stopPropagation()}
    >
      <CanvasNodeCreateMenu
        triggerClassName="grid size-[34px] cursor-pointer place-items-center rounded-pill border-0 bg-accent text-ink-inverse transition-[background,color,scale] duration-[160ms] ease-optical hover:scale-[1.05] hover:bg-accent-hover"
        triggerContent={<Plus size={17} strokeWidth={2.2} />}
        triggerTestID="toolbar-add"
        onAdd={onAdd}
      />

      <Button
        variant="icon"
        size="md"
        className="hover:bg-interactive-hover"
        data-testid="toolbar-library"
        aria-label={messages.canvasToolbarLibrary()}
        title={messages.canvasToolbarLibrary()}
        onClick={onOpenLibrary}
      >
        <Library size={16} />
      </Button>

      <Button
        variant="icon"
        size="md"
        className="hover:bg-interactive-hover"
        data-testid="toolbar-import"
        aria-label={messages.canvasImportLocalMedia()}
        title={messages.canvasImportLocalMedia()}
        onClick={onImport}
      >
        <Upload size={16} />
      </Button>
    </Surface>
  );
}

interface EmptyCanvasGuideProps {
  onAdd: (kind: NodeKind) => Promise<boolean | void> | boolean | void;
  onImport: () => Promise<void> | void;
}

export function EmptyCanvasGuide({ onAdd, onImport }: EmptyCanvasGuideProps): React.JSX.Element {
  const { messages } = useLocale();
  return (
    <Surface
      as="section"
      variant="hud"
      radius="pill"
      className="pointer-events-none absolute top-1/2 left-1/2 z-20 flex -translate-x-1/2 -translate-y-1/2 items-center gap-1 p-[5px]"
      data-testid="empty-canvas-guide"
      aria-label={messages.canvasEmptyGuideAriaLabel()}
    >
      <CanvasNodeCreateMenu
        triggerClassName="pointer-events-auto inline-flex h-[34px] cursor-pointer items-center gap-[7px] rounded-pill border-0 bg-interactive-active px-[13px] text-[11.5px] font-semibold text-ink-primary transition-[background,color] duration-[160ms] ease-optical hover:bg-interactive-strong"
        triggerContent={
          <>
            <Plus size={15} />
            <span>{messages.canvasAddNode()}</span>
          </>
        }
        triggerTestID="empty-canvas-add"
        handoffsFocusOnCreate
        onAdd={(kind) => onAdd(kind)}
      />
      <Button
        variant="ghost"
        size="md"
        className="pointer-events-auto h-[34px] gap-[7px] bg-interactive-rest px-[13px] text-[11.5px] font-semibold text-ink-secondary hover:bg-interactive-active hover:text-ink-primary"
        data-testid="empty-canvas-import"
        onClick={() => {
          void onImport();
        }}
      >
        <Upload size={15} />
        <span>{messages.canvasImportLocalMedia()}</span>
      </Button>
    </Surface>
  );
}
