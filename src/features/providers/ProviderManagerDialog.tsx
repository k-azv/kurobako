import { type ReactElement } from "react";
import { useProviderForm, createProviderEditorActions } from "./providerEditorActions";
import { renderProviderManager } from "./providerEditorView";

export function ProviderManagerDialog({
  open,
  onOpenChange,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
}): ReactElement {
  const editor = useProviderForm({ open });
  const actions = createProviderEditorActions(editor);
  return renderProviderManager({ ...editor, ...actions, onOpenChange });
}
