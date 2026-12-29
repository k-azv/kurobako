import { formatApiError } from "@/api/client";
import { Button } from "@/components/ui/button";
import { CircleAlert, RotateCcw, TriangleAlert } from "@/components/ui/icons";
import { useLocale } from "@/lib/i18n";

export interface ImageEditModelStatusBannerProps {
  readonly isError: boolean;
  readonly isPending: boolean;
  readonly error: unknown;
  readonly protectedMode: boolean;
  readonly hasModels: boolean;
  readonly loadFailedFallback: string;
  readonly protectedMessage: string;
  readonly emptyMessage: string;
  readonly manageProvidersLabel: string;
  readonly errorTestID: string;
  readonly noticeTestID: string;
  readonly manageProvidersTestID: string;
  readonly retryTestID?: string;
  readonly onRetry: () => void;
  readonly onManageProviders: () => void;
}

export function ImageEditModelStatusBanner({
  isError,
  isPending,
  error,
  protectedMode,
  hasModels,
  loadFailedFallback,
  protectedMessage,
  emptyMessage,
  manageProvidersLabel,
  errorTestID,
  noticeTestID,
  manageProvidersTestID,
  retryTestID,
  onRetry,
  onManageProviders,
}: ImageEditModelStatusBannerProps): React.JSX.Element | null {
  const { messages } = useLocale();

  if (isError) {
    return (
      <div role="alert" data-testid={errorTestID} className="image-editor-error-banner">
        <CircleAlert size={14} className="flex-none" aria-hidden="true" />
        <span className="min-w-0 flex-1 break-words">
          {formatApiError(error, "provider", loadFailedFallback)}
        </span>
        <Button variant="secondary" size="xs" data-testid={retryTestID} onClick={onRetry}>
          <RotateCcw size={12} aria-hidden="true" />
          <span>{messages.imageEditorRetry()}</span>
        </Button>
      </div>
    );
  }

  if (!isPending && (protectedMode || !hasModels)) {
    return (
      <div role="status" data-testid={noticeTestID} className="image-editor-notice-banner">
        <TriangleAlert size={14} className="flex-none" aria-hidden="true" />
        <span className="min-w-0 flex-1 break-words">
          {protectedMode ? protectedMessage : emptyMessage}
        </span>
        <Button
          variant="secondary"
          size="xs"
          data-testid={manageProvidersTestID}
          onClick={onManageProviders}
        >
          {manageProvidersLabel}
        </Button>
      </div>
    );
  }

  return null;
}
