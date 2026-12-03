import { useId, useLayoutEffect, useRef, useState, type ReactNode, type RefObject } from "react";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog";

interface VersionDialogShellProps {
  anchorRef: RefObject<HTMLDivElement | null>;
  title: string;
  description?: ReactNode;
  busy: boolean;
  onClose: () => void;
  initialFocus?: RefObject<HTMLElement | null>;
  testID: string;
  children: ReactNode;
}

export function VersionDialogShell({
  anchorRef,
  title,
  description,
  busy,
  onClose,
  initialFocus,
  testID,
  children,
}: VersionDialogShellProps): React.JSX.Element {
  const dialogRef = useRef<HTMLDivElement>(null);
  const [position, setPosition] = useState({ left: 0, top: 0 });
  const [placed, setPlaced] = useState(false);
  const titleID = useId();
  const descriptionID = useId();

  useLayoutEffect(() => {
    const place = () => {
      const dialog = dialogRef.current;
      const anchor = anchorRef.current;
      const width = dialog?.offsetWidth || 320;
      const height = dialog?.offsetHeight || 180;
      const margin = 10;
      const anchorRect = anchor?.getBoundingClientRect();
      const anchorLeft = anchorRect?.left ?? window.innerWidth / 2;
      const anchorWidth = anchorRect?.width ?? 0;
      const anchorTop = anchorRect?.top ?? window.innerHeight / 2;
      const anchorBottom = anchorRect?.bottom ?? anchorTop;
      let left = anchorLeft + anchorWidth / 2 - width / 2;
      let top = anchorBottom + 8;
      if (top + height > window.innerHeight - margin) {
        top = anchorTop - height - 8;
      }
      left = Math.min(Math.max(margin, left), Math.max(margin, window.innerWidth - width - margin));
      top = Math.min(Math.max(margin, top), Math.max(margin, window.innerHeight - height - margin));
      setPosition({ left, top });
      setPlaced(true);
    };
    place();
    const frame = requestAnimationFrame(place);
    const dialog = dialogRef.current;
    const observer = dialog ? new ResizeObserver(place) : null;
    if (dialog) observer?.observe(dialog);
    window.addEventListener("resize", place);
    window.addEventListener("scroll", place, true);
    return () => {
      cancelAnimationFrame(frame);
      observer?.disconnect();
      window.removeEventListener("resize", place);
      window.removeEventListener("scroll", place, true);
    };
  }, [anchorRef]);

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open && !busy) onClose();
      }}
    >
      <DialogContent
        ref={dialogRef}
        className="version-dialog"
        backdropClassName="version-dialog-backdrop"
        viewportClassName="version-dialog-viewport"
        data-testid={testID}
        aria-labelledby={titleID}
        aria-describedby={description ? descriptionID : undefined}
        initialFocus={initialFocus ?? dialogRef}
        finalFocus={() => false}
        tabIndex={-1}
        style={{
          left: position.left,
          top: position.top,
          visibility: placed ? "visible" : "hidden",
        }}
        onContextMenu={(event) => {
          event.preventDefault();
          event.stopPropagation();
        }}
        onDoubleClick={(event) => event.stopPropagation()}
      >
        <DialogTitle id={titleID} className="version-dialog-title">
          {title}
        </DialogTitle>
        {description ? (
          <DialogDescription id={descriptionID} className="version-dialog-description">
            {description}
          </DialogDescription>
        ) : null}
        {children}
      </DialogContent>
    </Dialog>
  );
}
