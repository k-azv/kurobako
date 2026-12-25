import type { ReactElement } from "react";
import { MenuItem } from "@/components/ui/menu";
import { formatFrameTimestampTenths } from "@/lib/formatters";
import { useLocale } from "@/lib/i18n";
import type { VideoExtractFrameMode } from "./videoFrameExtract";

export interface ExtractFrameMenuItemsProps {
  readonly prefix: string;
  readonly currentTimeMs: number;
  readonly disabled?: boolean;
  readonly onSelect: (mode: VideoExtractFrameMode) => void;
}

export function ExtractFrameMenuItems({
  prefix,
  currentTimeMs,
  disabled = false,
  onSelect,
}: ExtractFrameMenuItemsProps): ReactElement {
  const { messages } = useLocale();
  return (
    <>
      <MenuItem
        testID={`${prefix}-current`}
        disabled={disabled}
        onClick={() => onSelect("current")}
      >
        <span>{messages.canvasMenuExtractFrameCurrent()}</span>
        <span className="ui-menu-shortcut pl-2 tabular-nums" data-testid={`${prefix}-current-time`}>
          {formatFrameTimestampTenths(currentTimeMs)}
        </span>
      </MenuItem>
      <MenuItem testID={`${prefix}-first`} disabled={disabled} onClick={() => onSelect("first")}>
        {messages.canvasMenuExtractFrameFirst()}
      </MenuItem>
      <MenuItem testID={`${prefix}-last`} disabled={disabled} onClick={() => onSelect("last")}>
        {messages.canvasMenuExtractFrameLast()}
      </MenuItem>
    </>
  );
}
