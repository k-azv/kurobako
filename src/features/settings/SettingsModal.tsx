import { SlidersHorizontal, Server, XIcon } from "@/components/ui/icons";
import { Button } from "@/components/ui/button";
import { DialogContent, DialogTitle } from "@/components/ui/dialog";
import type { SettingsSection } from "@/components/shared/settingsModalContext";
import { useLocale } from "@/lib/i18n";
import { GeneralSettingsPane } from "./GeneralSettingsPane";
import type { SettingsLeaveGuard } from "./SettingsModalProvider";

export interface SettingsModalProps {
  section: SettingsSection;
  targetProviderId: string | null;
  onSectionChange: (section: SettingsSection) => void;
  onClose: () => void;
  registerLeaveGuard: (guard: SettingsLeaveGuard) => () => void;
  finalFocus: () => boolean | HTMLElement;
}

const NAV_BASE =
  "flex h-[34px] cursor-pointer items-center gap-[9px] rounded-sm border-0 px-2.5 text-left text-[13px] transition-colors duration-150 ease-optical";
const NAV_ACTIVE = "bg-interactive-active font-semibold text-ink-primary";
const NAV_IDLE =
  "bg-transparent font-medium text-ink-secondary hover:bg-interactive-subtle hover:text-ink-primary";

export function SettingsModal({
  section,
  targetProviderId,
  onSectionChange,
  onClose,
  finalFocus,
}: SettingsModalProps): React.JSX.Element {
  const { messages } = useLocale();
  const sectionTitle =
    section === "general" ? messages.settingsNavGeneral() : messages.settingsNavProviders();

  return (
    <DialogContent
      className="flex! h-[min(676px,calc(100vh-48px))]! max-h-[calc(100vh-48px)]! w-[min(980px,calc(100vw-48px))]! flex-row overflow-hidden! p-0! max-[760px]:h-[min(640px,calc(100vh-24px))]! max-[760px]:w-[calc(100vw-24px)]!"
      data-testid="settings-modal"
      finalFocus={finalFocus}
    >
      <nav
        className="flex w-[156px] flex-none flex-col gap-1 border-r border-border-subtle bg-sunken px-3 pt-[18px] pb-3.5"
        aria-label={messages.settingsNavAriaLabel()}
      >
        <DialogTitle className="m-0 px-2.5 pt-0.5 pb-3.5 text-[15px] font-semibold text-ink-primary">
          {messages.settingsTitle()}
        </DialogTitle>
        <button
          className={`${NAV_BASE} ${section === "general" ? NAV_ACTIVE : NAV_IDLE}`}
          data-testid="settings-nav-general"
          type="button"
          aria-current={section === "general" ? "page" : undefined}
          onClick={() => onSectionChange("general")}
        >
          <SlidersHorizontal size={15} aria-hidden="true" />
          {messages.settingsNavGeneral()}
        </button>
        <button
          className={`${NAV_BASE} ${section === "providers" ? NAV_ACTIVE : NAV_IDLE}`}
          data-testid="settings-nav-providers"
          type="button"
          aria-current={section === "providers" ? "page" : undefined}
          onClick={() => onSectionChange("providers")}
        >
          <Server size={15} aria-hidden="true" />
          {messages.settingsNavProviders()}
        </button>
      </nav>
      <section className="flex min-h-0 min-w-0 flex-1 flex-col bg-panel">
        <header className="flex h-14 flex-none items-center justify-between gap-3 border-b border-border-subtle pr-[18px] pl-[22px]">
          <h2 className="m-0 truncate text-[15px] font-semibold text-ink-primary">
            {sectionTitle}
          </h2>
          <Button
            className="size-[27px]! flex-none bg-interactive-rest! p-0! text-ink-secondary! hover:not-disabled:bg-interactive-active! hover:not-disabled:text-ink-primary!"
            data-testid="settings-close-button"
            type="button"
            variant="icon"
            size="sm"
            aria-label={messages.settingsCloseAriaLabel()}
            title={messages.sharedActionClose()}
            onClick={onClose}
          >
            <XIcon size={15} aria-hidden="true" />
          </Button>
        </header>
        <div className="flex min-h-0 flex-1 flex-col gap-[18px] overflow-y-auto px-[22px] pt-5 pb-6">
          {section === "general" ? (
            <GeneralSettingsPane />
          ) : (
            <div
              className="flex flex-1 items-center justify-center rounded-lg border border-border-subtle bg-base px-4 py-6 text-[13px] text-ink-muted"
              data-testid="settings-providers-pane"
              data-target-provider-id={targetProviderId ?? ""}
            >
              {messages.settingsProvidersPlaceholder()}
            </div>
          )}
        </div>
      </section>
    </DialogContent>
  );
}
