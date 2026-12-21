import { SlidersHorizontal, Server } from "@/components/ui/icons";
import { DialogCloseButton, DialogContent, DialogTitle } from "@/components/ui/dialog";
import type { SettingsSection } from "@/components/shared/settingsModalContext";
import { useLocale } from "@/lib/i18n";
import { GeneralSettingsPane } from "./GeneralSettingsPane";
import { ProvidersSettingsPane } from "./ProvidersSettingsPane";

export interface SettingsModalProps {
  section: SettingsSection;
  targetProviderId: string | null;
  onSectionChange: (section: SettingsSection) => void;
  onClose: () => void;
  finalFocus: () => boolean | HTMLElement;
}

const NAV_BASE =
  "flex h-[34px] cursor-pointer items-center gap-[9px] rounded-sm border-0 px-2.5 text-left text-[13px] transition-[background-color,color,transform] duration-150 ease-optical active:scale-[0.98]";
const NAV_ACTIVE = "bg-interactive-active font-semibold text-ink-primary";
const NAV_IDLE =
  "bg-transparent font-medium text-ink-secondary hover:bg-interactive-subtle hover:text-ink-primary";

export function SettingsModal({
  section,
  targetProviderId,
  onSectionChange,
  onClose: _onClose,
  finalFocus,
}: SettingsModalProps): React.JSX.Element {
  const { messages } = useLocale();
  const sectionTitle =
    section === "general" ? messages.settingsNavGeneral() : messages.settingsNavProviders();
  const closeButton = (
    <DialogCloseButton
      data-testid="settings-close-button"
      aria-label={messages.settingsCloseAriaLabel()}
      title={messages.sharedActionClose()}
    />
  );

  return (
    <DialogContent
      size="wide"
      className="flex h-[min(676px,calc(100vh-48px))] w-[min(980px,calc(100vw-48px))] flex-row max-[760px]:h-[min(640px,calc(100vh-24px))] max-[760px]:w-[calc(100vw-24px)]"
      data-testid="settings-modal"
      finalFocus={finalFocus}
    >
      <nav
        className="flex w-[156px] flex-none flex-col gap-1 border-r border-border-subtle bg-sunken px-3 pt-[18px] pb-3.5 max-[880px]:w-[140px] max-[880px]:px-2.5"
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
          <span className="truncate">{messages.settingsNavGeneral()}</span>
        </button>
        <button
          className={`${NAV_BASE} ${section === "providers" ? NAV_ACTIVE : NAV_IDLE}`}
          data-testid="settings-nav-providers"
          type="button"
          aria-current={section === "providers" ? "page" : undefined}
          onClick={() => onSectionChange("providers")}
        >
          <Server size={15} aria-hidden="true" />
          <span className="truncate">{messages.settingsNavProviders()}</span>
        </button>
      </nav>
      <section className="relative flex min-h-0 min-w-0 flex-1 flex-col bg-panel">
        {section === "general" ? (
          <div
            key="general"
            className="flex min-h-0 flex-1 flex-col transition-[opacity,transform] duration-150 ease-optical motion-reduce:transition-none starting:translate-y-1 starting:opacity-0"
          >
            <header className="flex h-14 flex-none items-center justify-between gap-3 border-b border-border-subtle pr-[18px] pl-[22px]">
              <h2 className="m-0 truncate text-[15px] font-semibold text-ink-primary">
                {sectionTitle}
              </h2>
              {closeButton}
            </header>
            <div className="flex min-h-0 flex-1 flex-col gap-[18px] overflow-y-auto px-[22px] pt-6 pb-8">
              <GeneralSettingsPane />
            </div>
          </div>
        ) : (
          <div
            key="providers"
            className="flex min-h-0 flex-1 flex-col transition-[opacity,transform] duration-150 ease-optical motion-reduce:transition-none starting:translate-y-1 starting:opacity-0"
          >
            <h2 className="sr-only">{sectionTitle}</h2>
            <ProvidersSettingsPane
              targetProviderId={targetProviderId}
              headerTitle={sectionTitle}
              closeButton={closeButton}
            />
          </div>
        )}
      </section>
    </DialogContent>
  );
}
