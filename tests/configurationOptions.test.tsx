import { expect, spyOn, test } from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { act } from "react";
import type { Root } from "react-dom/client";
import { events, Generation, type DynamicOptionsResult, type Parameter } from "@/mygo";

const voice: Parameter = {
  key: "voice_id",
  label: "音色",
  kind: "dynamic_option",
  default: "voice-b",
  options: [],
  advanced: false,
  dynamic_options: true,
};

test("voice labels survive model switches and catalogue reloads, with a placeholder for a cold provider", async () => {
  GlobalRegistrator.register();
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  const subscribe = spyOn(events.resourceChanged, "on").mockReturnValue(() => {});
  const providerB = Promise.withResolvers<DynamicOptionsResult>();
  const listOptions = spyOn(Generation, "listOptions").mockImplementation((providerID) =>
    providerID === "b"
      ? providerB.promise
      : Promise.resolve({
          options: [{ value: "voice-a", label: "服务商 A 音色" }],
          from_cache: true,
        }),
  );
  let root: Root | undefined;
  try {
    const { createRoot } = await import("react-dom/client");
    const { ConfigurationOptionsProvider } =
      await import("@/features/configuration/configurationOptions");
    const { ParameterControl } = await import("@/features/configuration/ConfigurationControls");
    const container = document.body.appendChild(document.createElement("div"));
    const testRoot = createRoot(container);
    root = testRoot;
    const render = (providerID: string, modelID: string, parameter: Parameter) => {
      testRoot.render(
        <ConfigurationOptionsProvider>
          <ParameterControl
            key={`${providerID}:${modelID}:voice_id`}
            providerID={providerID}
            modelID={modelID}
            parameter={parameter}
            value={`voice-${providerID}`}
            constraints={[]}
            params={{}}
            suspended={false}
            readOnly={false}
            onChange={() => {}}
          />
        </ConfigurationOptionsProvider>,
      );
    };
    const label = () => container.querySelector("[data-dynamic-value]")?.textContent;

    await act(async () => render("a", "turbo", voice));
    expect(label()).toBe("服务商 A 音色");
    await act(async () => render("a", "hd", { ...voice, options: [] }));
    expect(label()).toBe("服务商 A 音色");
    await act(async () => render("a", "hd", { ...voice, options: [] }));
    expect(label()).toBe("服务商 A 音色");
    expect(listOptions.mock.calls).toEqual([["a", "voice_id", false]]);

    await act(async () => render("b", "hd", voice));
    expect(label()).toBe("加载中");
    await act(async () => render("b", "hd", { ...voice, options: [] }));
    expect(label()).toBe("加载中");
    await act(async () =>
      providerB.resolve({
        options: [{ value: "voice-b", label: "服务商 B 音色" }],
        from_cache: false,
      }),
    );
    expect(label()).toBe("服务商 B 音色");
    await act(async () => render("a", "turbo", voice));
    expect(label()).toBe("服务商 A 音色");
    expect(listOptions.mock.calls).toEqual([
      ["a", "voice_id", false],
      ["b", "voice_id", false],
    ]);
  } finally {
    await act(async () => root?.unmount());
    listOptions.mockRestore();
    subscribe.mockRestore();
    Reflect.deleteProperty(globalThis, "IS_REACT_ACT_ENVIRONMENT");
    await GlobalRegistrator.unregister();
  }
});
