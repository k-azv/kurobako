import { memo } from "react";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog";
import { shouldIsolateOverlayUndo } from "@/lib/uiTargets";
import { ReferencePickerPanel, type ReferencePickerProps } from "./ReferencePickerPanel";

export type { ReferencePickerProps } from "./ReferencePickerPanel";

export const ReferencePicker = memo(function ReferencePicker({
  open,
  suspended = false,
  onOpenChange,
  ...panelProps
}: ReferencePickerProps): React.JSX.Element {
  const visible = open && !suspended;
  return (
    <Dialog
      open={visible}
      onOpenChange={(nextOpen) => {
        if (!suspended) onOpenChange(nextOpen);
      }}
    >
      <DialogContent
        className="reference-picker-dialog"
        finalFocus={!suspended}
        data-testid="reference-picker-dialog"
        onKeyDownCapture={(event) => {
          if (!shouldIsolateOverlayUndo(event.nativeEvent)) return;
          event.preventDefault();
          event.stopPropagation();
        }}
        onKeyDown={(event) => {
          if (event.key === "Escape") {
            event.preventDefault();
            event.stopPropagation();
            onOpenChange(false);
          }
        }}
      >
        {visible ? (
          <ReferencePickerPanel
            {...panelProps}
            open={visible}
            suspended={suspended}
            onOpenChange={onOpenChange}
            title={<DialogTitle>添加参考素材</DialogTitle>}
            description={<DialogDescription>选择用于当前输入模式的媒体参考</DialogDescription>}
          />
        ) : null}
      </DialogContent>
    </Dialog>
  );
});
