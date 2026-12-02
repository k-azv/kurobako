import { createContext, useCallback, useContext, useEffect, useRef, useState } from "react";
import type { ReactElement, ReactNode } from "react";
import { events, Generation, type ParameterOption } from "@/mygo";

interface OptionList {
  providerID: string;
  options?: ParameterOption[];
  loading: boolean;
  error?: unknown;
  refreshError?: string;
}

interface ConfigurationOptions {
  lists: Map<string, OptionList>;
  load: (providerID: string, parameterKey: string, refresh: boolean) => Promise<void>;
}

const OptionsContext = createContext<ConfigurationOptions | null>(null);

function optionKey(providerID: string, parameterKey: string) {
  return JSON.stringify([providerID, parameterKey]);
}

export function ConfigurationOptionsProvider({ children }: { children: ReactNode }): ReactElement {
  const [lists, setLists] = useState(new Map<string, OptionList>());
  const requests = useRef(new Map<string, { providerID: string }>());
  const load = useCallback(async (providerID: string, parameterKey: string, refresh: boolean) => {
    const key = optionKey(providerID, parameterKey);
    if (!refresh && requests.current.has(key)) return;

    // 每个选项列表只接受最后发起的请求，服务商变更时使对应的在途结果失效
    const request = { providerID };
    requests.current.set(key, request);
    setLists((current) =>
      new Map(current).set(key, { providerID, options: current.get(key)?.options, loading: true }),
    );
    let result: OptionList;
    try {
      const response = await Generation.listOptions(providerID, parameterKey, refresh);
      result = {
        providerID,
        loading: false,
        options: response.options,
        refreshError: response.refresh_error,
      };
    } catch (error) {
      result = { providerID, loading: false, error };
    }
    if (requests.current.get(key) !== request) return;
    requests.current.delete(key);
    setLists((current) =>
      new Map(current).set(key, {
        ...result,
        options: result.options ?? current.get(key)?.options,
      }),
    );
  }, []);

  useEffect(() => {
    const inFlight = requests.current;
    const unsubscribe = events.resourceChanged.on(({ resource, id }) => {
      if (resource !== "provider") return;
      for (const [key, request] of inFlight) {
        if (!id || request.providerID === id) inFlight.delete(key);
      }
      setLists(
        (current) => new Map([...current].filter(([, list]) => id && list.providerID !== id)),
      );
    });
    return () => {
      unsubscribe();
      inFlight.clear();
    };
  }, []);

  return <OptionsContext.Provider value={{ lists, load }}>{children}</OptionsContext.Provider>;
}

export function useConfigurationOptions(
  providerID: string,
  parameterKey: string,
): {
  list: OptionList | undefined;
  refresh: () => void;
} {
  const context = useContext(OptionsContext);
  if (!context) throw new Error("Dynamic parameters require ConfigurationOptionsProvider");
  const { lists, load } = context;
  const list = lists.get(optionKey(providerID, parameterKey));
  const needsLoad = !list;
  useEffect(() => {
    if (providerID && needsLoad) void load(providerID, parameterKey, false);
  }, [needsLoad, load, parameterKey, providerID]);
  return { list, refresh: () => void load(providerID, parameterKey, true) };
}
