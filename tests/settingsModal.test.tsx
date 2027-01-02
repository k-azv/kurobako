import { act, useEffect, useState, type ReactNode } from "react";
import { describe, expect, mock, test } from "bun:test";
import { QueryClientProvider } from "@tanstack/react-query";
import { createAppQueryClient, queryKeys } from "@/api/queries";
import { GeneralSettingsPane } from "@/features/settings/GeneralSettingsPane";
import { createWorkspaceBackend } from "./helpers/coordinators";
import { click, flushMicrotasks, pressKey, render, waitFor } from "./helpers/dom";
import { makeProject } from "./helpers/factories";
import { useZhLocale } from "./helpers/zhLocale";
import { registerCleanup } from "./setup";
import {
  SettingsModalProvider,
  useRegisterSettingsLeaveGuard,
} from "@/features/settings/SettingsModalProvider";
import { Workspace } from "@/features/workspace/Workspace";
import {
  useSettingsModalActions,
  type OpenSettingsOptions,
} from "@/components/shared/settingsModalContext";
import { useLocale } from "@/lib/i18n";
import type { LocaleOption, LocaleSettings } from "@/mygo";

useZhLocale();

const DEFAULT_SUPPORTED_LOCALES: LocaleOption[] = [
  { tag: "en", autonym: "English" },
  { tag: "zh-Hans", autonym: "简体中文" },
  { tag: "zh-Hant", autonym: "繁體中文" },
];

function createLocaleController(
  options: {
    chosenLocale?: string;
    effectiveLocale?: string;
    supportedLocales?: LocaleOption[];
    systemEffective?: string;
    failSetCode?: string;
  } = {},
) {
  const state: LocaleSettings = {
    chosen_locale: options.chosenLocale ?? "zh-Hans",
    effective_locale: options.effectiveLocale ?? "zh-Hans",
    supported_locales: options.supportedLocales ?? DEFAULT_SUPPORTED_LOCALES,
  };
  const systemEffective = options.systemEffective ?? "en";
  const setCalls: string[] = [];
  const handle = (method: string, args: unknown[]): Promise<unknown> | undefined => {
    if (method === "App.GetLocaleSettings") {
      return Promise.resolve(structuredClone(state));
    }
    if (method === "App.GetCLIToolStatus") {
      return Promise.resolve({ installed: false, disabled: true, disabled_reason: "dev" });
    }
    if (method === "Generation.GetProvidersState") {
      return Promise.resolve({ status: "ready", providers: [] });
    }
    if (method === "Generation.GetRegistryCatalog") {
      return Promise.resolve({
        presets: [],
        builtin_media_models: [],
        media_protocols: [],
        llm_protocols: [],
      });
    }
    if (method !== "App.SetLocale") return undefined;
    const tag = String(args[0] ?? "");
    setCalls.push(tag);
    if (options.failSetCode) {
      return Promise.reject(
        new Error(
          `kurobako_err:{"code":${JSON.stringify(options.failSetCode)},"params":{"tag":${JSON.stringify(tag)}}}`,
        ),
      );
    }
    state.chosen_locale = tag;
    state.effective_locale = tag === "" ? systemEffective : tag;
    return Promise.resolve(structuredClone(state));
  };
  const install = (): void => {
    const call = async (method: string, ...args: unknown[]) => {
      const result = handle(method, args);
      if (result === undefined) throw new Error(`unexpected call ${method}`);
      return result;
    };
    Object.assign(globalThis, { mygo: { call, on: () => () => {} } });
    registerCleanup(() => {
      Reflect.deleteProperty(globalThis, "mygo");
    });
  };
  return { state, setCalls, handle, install };
}

interface SettingsHostProps {
  options?: OpenSettingsOptions;
}

function SettingsHost({ options }: SettingsHostProps): React.JSX.Element {
  const { openSettings } = useSettingsModalActions();
  const { messages } = useLocale();
  const [clicks, setClicks] = useState(0);
  return (
    <div data-testid="settings-host">
      <span data-testid="settings-host-clicks">{clicks}</span>
      <span data-testid="settings-host-label">{messages.settingsTitle()}</span>
      <button
        data-testid="settings-host-open"
        type="button"
        onClick={() => {
          setClicks((current) => current + 1);
          openSettings(options ?? { section: "general" });
        }}
      >
        {messages.settingsTitle()}
      </button>
    </div>
  );
}

function LeaveGuardRegistrar({ pending }: { pending: Array<() => void> }) {
  const registerLeaveGuard = useRegisterSettingsLeaveGuard();
  useEffect(
    () =>
      registerLeaveGuard({
        guardLeave: (proceed) => {
          pending.push(proceed);
        },
      }),
    [pending, registerLeaveGuard],
  );
  return <span data-testid="leave-guard-registrar" />;
}

function mountWithSettings(children: ReactNode) {
  return render(<SettingsModalProvider>{children}</SettingsModalProvider>);
}

const modalElement = (): HTMLElement | null =>
  document.querySelector<HTMLElement>('[data-testid="settings-modal"]');

const waitModalOpen = (): Promise<void> =>
  waitFor(() => modalElement() !== null, "settings modal open");

const waitModalClosed = (): Promise<void> =>
  waitFor(() => modalElement() === null, "settings modal closed");

const waitLanguageLabel = (label: string): Promise<void> =>
  waitFor(
    () =>
      document.querySelector('[data-testid="settings-language-trigger"]')?.textContent?.trim() ===
      label,
    `language trigger label ${label}`,
  );

function openLanguagePopup(): Promise<void> {
  return waitFor(
    () => document.querySelector('[data-testid="settings-language-popup"]') !== null,
    "language popup open",
  );
}

describe("settings modal shell", () => {
  test("opens over a mounted host, preserves host state, and restores focus on Escape and close button", async () => {
    const locale = createLocaleController();
    locale.install();
    const view = await mountWithSettings(<SettingsHost />);
    const host = view.byTestID("settings-host");
    const openButton = view.byTestID("settings-host-open");

    await act(async () => {
      openButton.focus();
    });
    expect(document.activeElement).toBe(openButton);
    await click(openButton);
    await waitModalOpen();

    expect(view.byTestID("settings-host")).toBe(host);
    expect(view.byTestID("settings-host-clicks").textContent).toBe("1");
    expect(view.byTestID("settings-host-label").textContent).toBe("设置");
    const modal = view.byTestID("settings-modal");
    expect(modal.querySelector("nav")?.getAttribute("aria-label")).toBe("设置分区");
    const navButtons = Array.from(modal.querySelectorAll<HTMLButtonElement>("nav button"));
    expect(navButtons.map((button) => button.dataset.testid)).toEqual([
      "settings-nav-general",
      "settings-nav-providers",
    ]);
    expect(navButtons.map((button) => button.textContent?.trim())).toEqual(["常规", "供应商"]);
    expect(view.byTestID("settings-nav-general").getAttribute("aria-current")).toBe("page");
    expect(modal.querySelector("section h2")?.textContent).toBe("常规");

    await pressKey(view.byTestID("settings-modal"), "Escape");
    await waitModalClosed();
    await waitFor(() => document.activeElement === openButton, "focus restored after Escape");
    expect(view.byTestID("settings-host")).toBe(host);
    expect(view.byTestID("settings-host-clicks").textContent).toBe("1");

    await act(async () => {
      openButton.focus();
    });
    await click(openButton);
    await waitModalOpen();
    await click(view.byTestID("settings-close-button"));
    await waitModalClosed();
    await waitFor(() => document.activeElement === openButton, "focus restored after close button");
    expect(view.byTestID("settings-host-clicks").textContent).toBe("2");
  });

  test("deep link selects providers with target provider and closes when the opening owner unmounts without callbacks", async () => {
    const locale = createLocaleController();
    locale.install();
    const onClose = mock(() => {});
    const tree = (showSource: boolean) => (
      <SettingsModalProvider>
        {showSource ? (
          <SettingsHost
            options={{ section: "providers", providerId: "prv-broken", onClose }}
          />
        ) : (
          <div data-testid="empty-host" />
        )}
      </SettingsModalProvider>
    );
    const view = await render(tree(true));
    await click(view.byTestID("settings-host-open"));
    await waitModalOpen();

    expect(view.byTestID("settings-nav-providers").getAttribute("aria-current")).toBe("page");
    expect(modalElement()?.querySelector("section h2")?.textContent).toBe("供应商");
    const pane = view.byTestID("settings-providers-pane");
    expect(pane.dataset.targetProviderId).toBe("prv-broken");

    await click(view.byTestID("settings-nav-general"));
    await waitLanguageLabel("简体中文");
    expect(view.byTestID("settings-nav-general").getAttribute("aria-current")).toBe("page");
    expect(view.queryTestID("settings-providers-pane")).toBeNull();

    await click(view.byTestID("settings-nav-providers"));
    await waitFor(
      () => document.querySelector('[data-testid="settings-providers-pane"]') !== null,
      "providers pane restored",
    );
    expect(view.byTestID("settings-nav-providers").getAttribute("aria-current")).toBe("page");
    expect(view.byTestID("settings-providers-pane").dataset.targetProviderId).toBe("prv-broken");
    await flushMicrotasks();

    await view.rerender(tree(false));
    await waitModalClosed();
    expect(onClose).not.toHaveBeenCalled();
  });

  test("registered leave guard gates section switches and closing until proceed is invoked", async () => {
    const locale = createLocaleController();
    locale.install();
    const pending: Array<() => void> = [];
    const view = await mountWithSettings(
      <>
        <SettingsHost />
        <LeaveGuardRegistrar pending={pending} />
      </>,
    );
    await click(view.byTestID("settings-host-open"));
    await waitModalOpen();
    await waitLanguageLabel("简体中文");

    await click(view.byTestID("settings-nav-providers"));
    expect(pending).toHaveLength(1);
    expect(view.byTestID("settings-nav-general").getAttribute("aria-current")).toBe("page");
    expect(view.queryTestID("settings-providers-pane")).toBeNull();
    await act(async () => pending.shift()!());
    await waitFor(
      () => document.querySelector('[data-testid="settings-providers-pane"]') !== null,
      "providers pane after leave guard proceeds",
    );
    expect(view.byTestID("settings-nav-providers").getAttribute("aria-current")).toBe("page");
    expect(pending).toHaveLength(0);

    await click(view.byTestID("settings-close-button"));
    await waitModalClosed();
  });

  test("workspace gear button opens the settings modal while the workspace stays mounted", async () => {
    const project = makeProject({ name: "画布" });
    const locale = createLocaleController();
    const backend = createWorkspaceBackend({
      project,
      handle: (method, args) => locale.handle(method, args),
    });
    const globals = Object.assign(globalThis, { mygo: backend.mygo });
    registerCleanup(() => {
      if ((globals as { mygo?: unknown }).mygo === backend.mygo) {
        Reflect.deleteProperty(globals, "mygo");
      }
    });
    const view = await render(
      <SettingsModalProvider>
        <Workspace project={project} onBack={() => {}} />
      </SettingsModalProvider>,
    );
    const workspace = view.byTestID("workspace");
    const gear = view.byTestID("workspace-settings-button");
    expect(gear.textContent).toBe("");
    expect(gear.getAttribute("aria-label")).toBe("设置");
    expect(gear.getAttribute("title")).toBe("设置");
    expect(view.queryTestID("hud-providers-button")).toBeNull();
    expect(view.byTestID("hud-volume")).toBeDefined();

    await click(gear);
    await waitModalOpen();
    expect(view.byTestID("workspace")).toBe(workspace);
    expect(view.byTestID("settings-nav-general").getAttribute("aria-current")).toBe("page");
    await waitLanguageLabel("简体中文");
    await click(view.byTestID("settings-nav-providers"));
    await waitFor(
      () => document.querySelector('[data-testid="settings-providers-pane"]') !== null,
      "providers pane open",
    );
    expect(view.byTestID("workspace")).toBe(workspace);
  });
});

describe("general settings language preference", () => {
  test("switches language live through App.SetLocale and updates system selection without locale change", async () => {
    const locale = createLocaleController({ systemEffective: "en" });
    locale.install();
    const view = await mountWithSettings(<SettingsHost />);
    await click(view.byTestID("settings-host-open"));
    await waitModalOpen();
    await waitLanguageLabel("简体中文");

    const trigger = view.byTestID("settings-language-trigger");
    await click(trigger);
    await openLanguagePopup();
    const options = Array.from(
      document.querySelectorAll<HTMLElement>('[data-testid="settings-language-popup"] [role="option"]'),
    );
    expect(options.map((option) => option.textContent?.trim())).toEqual([
      "跟随系统",
      "English",
      "简体中文",
      "繁體中文",
    ]);
    expect(
      document.querySelector('[data-testid="settings-language-popup"] .ui-select-separator'),
    ).not.toBeNull();

    await click(view.byTestID("settings-language-option-en"));
    await waitFor(() => document.documentElement.lang === "en", "html lang en");
    expect(document.documentElement.dir).toBe("ltr");
    await waitLanguageLabel("English");
    expect(locale.setCalls).toEqual(["en"]);
    expect(view.byTestID("settings-host-label").textContent).toBe("Settings");
    expect(view.byTestID("settings-nav-general").textContent).toBe("General");
    expect(view.byTestID("settings-nav-providers").textContent).toBe("Providers");
    expect(modalElement()?.querySelector("section h2")?.textContent).toBe("General");

    await click(view.byTestID("settings-language-trigger"));
    await openLanguagePopup();
    await click(view.byTestID("settings-language-option-system"));
    await waitFor(() => locale.setCalls.length === 2, "system locale requested");
    expect(locale.setCalls).toEqual(["en", ""]);
    await waitLanguageLabel("System");
    expect(locale.state.chosen_locale).toBe("");
    expect(document.documentElement.lang).toBe("en");
    expect(document.documentElement.dir).toBe("ltr");
    expect(view.byTestID("settings-nav-general").textContent).toBe("General");
  });

  test("invalidates provider catalog and project queries when app locale changes", async () => {
    const locale = createLocaleController({ systemEffective: "en" });
    locale.install();
    const client = createAppQueryClient();
    client.setQueryData(queryKeys.providers.catalog(), {
      presets: [],
      builtin_media_models: [],
      media_protocols: [],
      llm_protocols: [],
    });
    client.setQueryData(queryKeys.projects.list(), []);
    const view = await render(
      <QueryClientProvider client={client}>
        <GeneralSettingsPane />
      </QueryClientProvider>,
    );
    await waitLanguageLabel("简体中文");
    expect(client.getQueryState(queryKeys.providers.catalog())?.isInvalidated).toBe(false);
    expect(client.getQueryState(queryKeys.projects.list())?.isInvalidated).toBe(false);

    await click(view.byTestID("settings-language-trigger"));
    await openLanguagePopup();
    await click(view.byTestID("settings-language-option-en"));
    await waitLanguageLabel("English");
    expect(client.getQueryState(queryKeys.providers.catalog())?.isInvalidated).toBe(true);
    expect(client.getQueryState(queryKeys.projects.list())?.isInvalidated).toBe(true);
    await view.unmount();
    client.clear();
  });

  test("cancels an in-flight locale settings query before caching SetLocale response", async () => {
    const state: LocaleSettings = {
      chosen_locale: "zh-Hans",
      effective_locale: "zh-Hans",
      supported_locales: DEFAULT_SUPPORTED_LOCALES,
    };
    const staleGate = Promise.withResolvers<LocaleSettings>();
    const heldStarted = Promise.withResolvers<void>();
    let holdNext = false;
    let getCalls = 0;
    const client = createAppQueryClient();
    client.setQueryData(queryKeys.app.localeSettings(), structuredClone(state));
    Object.assign(globalThis, {
      mygo: {
        call: async (method: string, ...args: unknown[]) => {
          if (method === "App.GetLocaleSettings") {
            getCalls += 1;
            if (holdNext) {
              holdNext = false;
              heldStarted.resolve();
              return staleGate.promise;
            }
            return structuredClone(state);
          }
          if (method === "App.GetCLIToolStatus") {
            return { installed: false, disabled: true, disabled_reason: "dev" };
          }
          if (method === "App.SetLocale") {
            const tag = String(args[0] ?? "");
            state.chosen_locale = tag;
            state.effective_locale = tag;
            return structuredClone(state);
          }
          throw new Error(`unexpected call ${method}`);
        },
        on: () => () => {},
      },
    });
    registerCleanup(() => {
      Reflect.deleteProperty(globalThis, "mygo");
    });
    const view = await render(
      <QueryClientProvider client={client}>
        <GeneralSettingsPane />
      </QueryClientProvider>,
    );
    await waitFor(() => getCalls >= 1 && document.querySelector('[data-testid="settings-language-trigger"]') !== null, "general settings loaded");
    await waitLanguageLabel("简体中文");

    holdNext = true;
    const refetch = client.refetchQueries({
      queryKey: queryKeys.app.localeSettings(),
      exact: true,
    });
    await heldStarted.promise;
    await click(view.byTestID("settings-language-trigger"));
    await openLanguagePopup();
    await click(document.querySelector<HTMLElement>('[data-testid="settings-language-option-en"]')!);
    await waitLanguageLabel("English");

    staleGate.resolve({
      chosen_locale: "zh-Hans",
      effective_locale: "zh-Hans",
      supported_locales: DEFAULT_SUPPORTED_LOCALES,
    });
    await refetch;
    await flushMicrotasks(4);
    expect(view.byTestID("settings-language-trigger").textContent?.trim()).toBe("English");
    expect(document.documentElement.lang).toBe("en");
    await view.unmount();
    client.clear();
  });

  test("shows localized alert and preserves current language when App.SetLocale rejects", async () => {
    const locale = createLocaleController({ failSetCode: "locale_unsupported" });
    locale.install();
    const view = await mountWithSettings(<SettingsHost />);
    await click(view.byTestID("settings-host-open"));
    await waitModalOpen();
    await waitLanguageLabel("简体中文");
    await click(view.byTestID("settings-language-trigger"));
    await openLanguagePopup();
    await click(view.byTestID("settings-language-option-en"));
    await waitFor(
      () => document.querySelector('[data-testid="settings-modal"] [role="alert"]') !== null,
      "language error alert",
    );
    const alert = document.querySelector<HTMLElement>(
      '[data-testid="settings-modal"] [role="alert"]',
    );
    expect(alert?.textContent).toBe("不支持该界面语言");
    expect(locale.setCalls).toEqual(["en"]);
    expect(document.documentElement.lang).toBe("zh-Hans");
    expect(view.byTestID("settings-language-trigger").textContent?.trim()).toBe("简体中文");
    expect(view.byTestID("settings-host-label").textContent).toBe("设置");
    await waitFor(
      () => document.querySelector('[data-testid="settings-language-popup"]') === null,
      "language popup closed after failure",
    );
    await flushMicrotasks(2);
  });
});
