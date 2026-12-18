import { describe, expect, test } from "bun:test";
import { createResourceEventHub, type ResourceChange } from "@/api/events";
import {
  bridgeResourceChangesToQueries,
  createAppQueryClient,
  queryKeys,
} from "@/api/queries";

describe("provider/tasks_changed query cache routing", () => {
  test("invalidates only GetProvidersState and keeps task and model caches isolated", async () => {
    const client = createAppQueryClient();
    let dispatchChange!: (change: ResourceChange) => void;
    const hub = createResourceEventHub((listener) => {
      dispatchChange = (change) => listener(change);
      return () => {};
    });
    const invalidated: string[] = [];
    const original = client.invalidateQueries.bind(client);
    client.invalidateQueries = ((filters: { queryKey?: readonly unknown[] }) => {
      if (filters.queryKey) invalidated.push(JSON.stringify(filters.queryKey));
      return original(filters);
    }) as typeof client.invalidateQueries;
    const unsub = bridgeResourceChangesToQueries(client, hub.subscribe);

    try {
      dispatchChange({ resource: "task", id: "task-1", kind: "updated", revision: 1 });
      expect(invalidated).toEqual([JSON.stringify(queryKeys.tasks.all)]);

      invalidated.length = 0;
      dispatchChange({ resource: "provider", id: "provider-1", kind: "tasks_changed", revision: 2 });
      expect(invalidated).toEqual([JSON.stringify(queryKeys.providers.state())]);
      expect(invalidated).not.toContain(JSON.stringify(queryKeys.providers.models("image")));
      expect(invalidated).not.toContain(
        JSON.stringify(queryKeys.providers.options("provider-1", "model-1", "voice_id")),
      );

      invalidated.length = 0;
      dispatchChange({ resource: "task", id: "task-2", kind: "created", revision: 3 });
      expect(invalidated).toEqual([JSON.stringify(queryKeys.tasks.all)]);

      invalidated.length = 0;
      dispatchChange({ resource: "provider", id: "provider-1", kind: "updated", revision: 4 });
      expect(invalidated).toEqual([
        JSON.stringify(queryKeys.providers.all),
        JSON.stringify(queryKeys.tasks.all),
      ]);
    } finally {
      unsub();
      client.clear();
    }
  });
});
