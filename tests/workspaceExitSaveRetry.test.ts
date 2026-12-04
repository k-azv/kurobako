import { expect, mock, test } from "bun:test";
import { WorkspaceSaveCoordinator } from "@/features/workspace/workspaceSaveCoordinator";

test.each(["leaveToProjects", "flushForQuit"] as const)(
  "%s keeps the full retry scope when the project write fails after the canvas flush",
  async (exit) => {
    let projectBlocked = true;
    let canvasBlocked = false;
    const flushCanvas = mock(async () => {
      if (canvasBlocked) throw new Error("canvas blocked");
    });
    const onBack = mock(() => {});
    const coordinator = new WorkspaceSaveCoordinator({
      projectID: "project",
      initialName: "Project",
      initialViewport: { x: 0, y: 0, zoom: 1 },
      debounceMs: 60_000,
      renameProject: async (_id, name) => {
        if (projectBlocked) throw new Error("disk full");
        return { name };
      },
      updateViewport: async (_id, viewport) => ({ viewport }),
      flushCanvas,
      onBack,
      onExternalViewport: () => {},
      formatError: String,
    });

    try {
      coordinator.updateName("Next");
      if (exit === "flushForQuit") {
        await expect(coordinator.flushForQuit()).rejects.toThrow("项目仍有未保存的变更");
      } else {
        await coordinator.leaveToProjects();
      }
      expect(flushCanvas).toHaveBeenCalledTimes(1);
      expect(coordinator.getSnapshot().status).toBe("error");

      projectBlocked = false;
      expect(await coordinator.flushNow()).toBe(true);
      expect(coordinator.getSnapshot().status).toBe("error");

      canvasBlocked = true;
      await coordinator.retrySave();
      expect(flushCanvas).toHaveBeenCalledTimes(2);
      expect(coordinator.getSnapshot().status).toBe("error");
      expect(coordinator.getSnapshot().saveError).toContain("canvas blocked");

      canvasBlocked = false;
      await coordinator.retrySave();
      expect(flushCanvas).toHaveBeenCalledTimes(3);
      expect(coordinator.getSnapshot().status).toBe("saved");
      expect(onBack).not.toHaveBeenCalled();
    } finally {
      coordinator.dispose();
    }
  },
);
