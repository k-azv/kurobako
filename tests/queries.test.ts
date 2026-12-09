import { afterEach, describe, expect, test } from "bun:test";
import { createResourceEventHub, type ResourceChange } from "@/api/events";
import {
  bridgeResourceChangesToQueries,
  createAppQueryClient,
  fetchWithTopicFreshness,
  queryKeys,
} from "@/api/queries";
import { makeTaskSummary } from "./helpers/factories";

const originalOnLineDescriptor = Object.getOwnPropertyDescriptor(Navigator.prototype, "onLine");

afterEach(() => {
  if (originalOnLineDescriptor) {
    Object.defineProperty(Navigator.prototype, "onLine", originalOnLineDescriptor);
  }
});

describe("createAppQueryClient & fetchWithTopicFreshness", () => {
  test("configures networkMode always so local queries and mutations still run when navigator is offline", async () => {
    Object.defineProperty(Navigator.prototype, "onLine", {
      configurable: true,
      get: () => false,
    });
    const client = createAppQueryClient();
    const defaults = client.getDefaultOptions();
    expect(defaults.queries?.networkMode).toBe("always");
    expect(defaults.mutations?.networkMode).toBe("always");

    const value = await client.fetchQuery({
      queryKey: ["offline-local-check"],
      queryFn: async () => "ok-offline",
    });
    expect(value).toBe("ok-offline");
    client.clear();
  });

  test("re-fetches tasks snapshot when a task event arrives while initial fetch is in-flight", async () => {
    const client = createAppQueryClient();
    let dispatchChange!: (change: ResourceChange) => void;
    const hub = createResourceEventHub((listener) => {
      dispatchChange = (change) => listener(change);
      return () => {};
    });
    const unsub = bridgeResourceChangesToQueries(client, hub.subscribe);

    try {
      const firstGate = Promise.withResolvers<string[]>();
      let calls = 0;
      const promise = client.fetchQuery({
        queryKey: queryKeys.tasks.project("project-1"),
        queryFn: () =>
          fetchWithTopicFreshness("tasks", async () => {
            calls += 1;
            if (calls === 1) return firstGate.promise;
            return ["terminal-snapshot"];
          }),
      });

      dispatchChange({ resource: "task", id: "task-1", kind: "updated", revision: 2 });
      firstGate.resolve(["stale-running-snapshot"]);

      await expect(promise).resolves.toEqual(["terminal-snapshot"]);
      expect(calls).toBe(2);
    } finally {
      unsub();
      client.clear();
    }
  });

  test("does not retry tasks fetch on project viewport-updated events and caps retries via maxRetries", async () => {
    const client = createAppQueryClient();
    let dispatchChange!: (change: ResourceChange) => void;
    const hub = createResourceEventHub((listener) => {
      dispatchChange = (change) => listener(change);
      return () => {};
    });
    const unsub = bridgeResourceChangesToQueries(client, hub.subscribe);

    try {
      const viewportGate = Promise.withResolvers<string>();
      let viewportCalls = 0;
      const viewportPromise = fetchWithTopicFreshness("tasks", async () => {
        viewportCalls += 1;
        return viewportGate.promise;
      });
      dispatchChange({ resource: "project", id: "p-1", kind: "viewport-updated", revision: 3 });
      viewportGate.resolve("no-retry");
      await expect(viewportPromise).resolves.toBe("no-retry");
      expect(viewportCalls).toBe(1);

      let boundedCalls = 0;
      const boundedResult = await fetchWithTopicFreshness(
        "tasks",
        async () => {
          boundedCalls += 1;
          dispatchChange({ resource: "task", id: "t-loop", kind: "updated", revision: boundedCalls });
          return `snap-${boundedCalls}`;
        },
        1,
      );
      expect(boundedCalls).toBe(2);
      expect(boundedResult).toBe("snap-2");
    } finally {
      unsub();
      client.clear();
    }
  });

  test("bumps providers epoch when active provider lock signature changes in task cache", async () => {
    const client = createAppQueryClient();
    const hub = createResourceEventHub(() => () => {});
    const unsub = bridgeResourceChangesToQueries(client, hub.subscribe);

    try {
      const runningTask = makeTaskSummary({
        id: "t-lock",
        project_id: "p-lock",
        provider_id: "prov-1",
        status: "running",
      });
      const succeededTask = makeTaskSummary({
        id: "t-lock",
        project_id: "p-lock",
        provider_id: "prov-1",
        status: "succeeded",
      });

      client.setQueryData(queryKeys.tasks.project("p-lock"), [runningTask]);

      const firstProviderGate = Promise.withResolvers<string[]>();
      let providerCalls = 0;
      const providerFetch = fetchWithTopicFreshness("providers", async () => {
        providerCalls += 1;
        if (providerCalls === 1) return firstProviderGate.promise;
        return ["unlocked-providers"];
      });

      client.setQueryData(queryKeys.tasks.project("p-lock"), [succeededTask]);
      firstProviderGate.resolve(["locked-providers"]);

      await expect(providerFetch).resolves.toEqual(["unlocked-providers"]);
      expect(providerCalls).toBe(2);
    } finally {
      unsub();
      client.clear();
    }
  });
});
