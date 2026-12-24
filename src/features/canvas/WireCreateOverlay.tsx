import { useEffect, useRef, type ReactElement } from "react";
import { Position, getBezierPath } from "@xyflow/react";
import { nodeKinds, type NodeKind } from "@/components/nodeKinds";
import { Link } from "@/components/ui/icons";
import { ContextMenu, MenuItem, menuPointAnchor, useMenuFocusReturn } from "@/components/ui/menu";
import { useLocale } from "@/lib/i18n";
import type { WireCreateSession } from "./useWireCreateNode";

export function WireCreateFrozenPreview({
  session,
}: {
  readonly session: WireCreateSession;
}): ReactElement {
  const [path, labelX, labelY] = getBezierPath({
    sourceX: session.originOffset.x,
    sourceY: session.originOffset.y,
    sourcePosition: Position.Right,
    targetX: session.dropOffset.x,
    targetY: session.dropOffset.y,
    targetPosition: Position.Left,
  });

  return (
    <div
      className="canvas-aggregate-wire"
      data-testid="wire-create-preview"
      data-mode={session.mode}
    >
      <svg className="canvas-aggregate-wire-svg">
        <path className="canvas-aggregate-wire-path" d={path} />
      </svg>
      {session.mode === "aggregate" ? (
        <div
          className="canvas-aggregate-pill"
          data-testid="wire-create-preview-pill"
          data-frozen="true"
          style={{ left: labelX, top: labelY }}
        >
          <Link size={11} aria-hidden="true" />
          <span>{session.sourceNodeIDs.length}</span>
        </div>
      ) : null}
    </div>
  );
}

export interface WireCreateMenuProps {
  readonly session: WireCreateSession;
  readonly onSelectKind: (kind: NodeKind) => void;
  readonly onCancel: () => void;
}

export function WireCreateMenu({
  session,
  onSelectKind,
  onCancel,
}: WireCreateMenuProps): ReactElement {
  const { messages } = useLocale();
  const escapeCloseRef = useRef(false);

  useEffect(() => {
    escapeCloseRef.current = false;
  }, [session.id]);

  const focusReturn = useMenuFocusReturn({
    menuKey: session.id,
    returnFocus: session.returnFocus,
    fallbackFocus: session.fallbackFocus,
    blockReturn: () => !escapeCloseRef.current,
  });

  return (
    <ContextMenu
      open
      onOpenChange={(open, details) => {
        if (open) return;
        const isEscape = details.reason === "escape-key";
        escapeCloseRef.current = isEscape;
        if (!isEscape) focusReturn.handoff();
        onCancel();
      }}
      anchor={menuPointAnchor(session.dropClient.x, session.dropClient.y)}
      side="bottom"
      align="start"
      sideOffset={0}
      finalFocus={focusReturn.finalFocus}
      className="min-w-[188px]"
      testID="wire-create-menu"
      ariaLabel={messages.canvasWireCreateMenuTitle()}
    >
      <span className="ui-menu-section" role="presentation">
        {messages.canvasWireCreateMenuTitle()}
      </span>
      {nodeKinds.map(({ kind, label, Icon }) => (
        <MenuItem
          key={kind}
          testID={`wire-create-${kind}`}
          icon={<Icon size={15} />}
          onClick={() => {
            escapeCloseRef.current = false;
            focusReturn.handoff();
            onSelectKind(kind);
          }}
        >
          {label}
        </MenuItem>
      ))}
    </ContextMenu>
  );
}
