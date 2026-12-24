import { afterEach, describe, expect, test } from "bun:test";
import { createResourceEventHub, type ResourceChange } from "@/api/events";
import {
  bridgeResourceChangesToQueries,
  createAppQueryClient,
  fetchWithTopicFreshness,
  queryKeys,
} from "@/api/queries";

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

  test("routes provider/tasks_changed to providers.state only and keeps task events isolated", async () => {
    const client = createAppQueryClient();
    let dispatchChange!: (change: ResourceChange) => void;
    const hub = createResourceEventHub((listener) => {
      dispatchChange = (change) => listener(change);
      return () => {};
    });
    const unsub = bridgeResourceChangesToQueries(client, hub.subscribe);
    const invalidated: string[] = [];
    const orig = client.invalidateQueries.bind(client);
    client.invalidateQueries = ((filters: { queryKey?: readonly unknown[] }) => {
      if (filters.queryKey) invalidated.push(JSON.stringify(filters.queryKey));
      return orig(filters);
    }) as typeof client.invalidateQueries;

    try {
      dispatchChange({ resource: "task", id: "task-1", kind: "created", revision: 1 });
      expect(invalidated).toEqual([JSON.stringify(queryKeys.tasks.all)]);

      invalidated.length = 0;
      dispatchChange({ resource: "provider", id: "prov-1", kind: "tasks_changed", revision: 2 });
      expect(invalidated).toEqual([JSON.stringify(queryKeys.providers.state())]);

      invalidated.length = 0;
      dispatchChange({ resource: "provider", id: "prov-1", kind: "updated", revision: 3 });
      expect(invalidated).toEqual([
        JSON.stringify(queryKeys.providers.all),
        JSON.stringify(queryKeys.tasks.all),
      ]);
    } finally {
      unsub();
      client.clear();
    }
  });

  test("re-fetches provider state when tasks_changed arrives while a fetch is in flight", async () => {
    const client = createAppQueryClient();
    let dispatchChange!: (change: ResourceChange) => void;
    const hub = createResourceEventHub((listener) => {
      dispatchChange = (change) => listener(change);
      return () => {};
    });
    const unsub = bridgeResourceChangesToQueries(client, hub.subscribe);
    try {
      const firstGate = Promise.withResolvers<string>();
      let calls = 0;
      const promise = client.fetchQuery({
        queryKey: queryKeys.providers.state(),
        queryFn: () =>
          fetchWithTopicFreshness("providers", async () => {
            calls += 1;
            if (calls === 1) return firstGate.promise;
            return "fresh-state";
          }),
      });
      dispatchChange({ resource: "provider", id: "prov-1", kind: "tasks_changed", revision: 2 });
      firstGate.resolve("stale-state");
      await expect(promise).resolves.toBe("fresh-state");
      expect(calls).toBe(2);
    } finally {
      unsub();
      client.clear();
    }
  });

  test("invalidates both asset metadata and derivation queries on asset resource changes", () => {
    const client = createAppQueryClient();
    let dispatchChange!: (change: ResourceChange) => void;
    const hub = createResourceEventHub((listener) => {
      dispatchChange = (change) => listener(change);
      return () => {};
    });
    const unsub = bridgeResourceChangesToQueries(client, hub.subscribe);
    const invalidated: string[] = [];
    const orig = client.invalidateQueries.bind(client);
    client.invalidateQueries = ((filters: { queryKey?: readonly unknown[] }) => {
      if (filters.queryKey) invalidated.push(JSON.stringify(filters.queryKey));
      return orig(filters);
    }) as typeof client.invalidateQueries;

    try {
      dispatchChange({ resource: "asset", id: "asset-crop-1", kind: "updated", revision: 1 });
      expect(invalidated).toContain(JSON.stringify(queryKeys.assets.metadata("asset-crop-1")));
      expect(invalidated).toContain(JSON.stringify(queryKeys.assets.derivation("asset-crop-1")));

      invalidated.length = 0;
      dispatchChange({ resource: "asset", id: "", kind: "updated", revision: 2 });
      expect(invalidated).toContain(JSON.stringify(queryKeys.assets.all));

      invalidated.length = 0;
      dispatchChange({ resource: "node", id: "node-7", kind: "updated", revision: 3 });
      expect(invalidated).toContain(JSON.stringify(queryKeys.nodes.versions("node-7")));

      invalidated.length = 0;
      dispatchChange({ resource: "node", id: "", kind: "updated", revision: 4 });
      expect(invalidated).toContain(JSON.stringify(queryKeys.nodes.all));
    } finally {
      unsub();
      client.clear();
    }
  });
});
