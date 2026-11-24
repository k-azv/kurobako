import { describe, expect, test } from "bun:test";
import {
  isMissingNode,
  isRemovedAttachmentError,
  isRevisionConflict,
  translateLibraryError,
  translateSubmitError,
  translateTaskActionError,
} from "../src/errorMessages";

function callError(method: string, message: string): Error {
  return Object.assign(new Error(message), {
    name: "CallError",
    method,
  });
}

describe("CallError contracts", () => {
  test("translateLibraryError keeps matching and prefix stripping", () => {
    expect(
      translateLibraryError(
        callError("Library.DeleteItem", "library: item not found"),
      ),
    ).toBe("该资源库条目不存在或已被删除");
    expect(
      translateLibraryError(
        callError("Assets.GetAsset", "asset: disk is full"),
      ),
    ).toBe("disk is full");
  });

  test("translateTaskActionError keeps matching and fallback", () => {
    expect(
      translateTaskActionError(
        callError("Generation.RefreshTask", "generation: task not found"),
      ),
    ).toBe("任务记录不存在或已被删除");
    expect(
      translateTaskActionError(
        callError(
          "Generation.RefreshTask",
          "generation: opaque internal failure",
        ),
      ),
    ).toBe("任务操作失败，请重试");
  });

  test("translateSubmitError keeps matching and fallback", () => {
    expect(
      translateSubmitError(
        callError(
          "Nodes.SubmitNodeTask",
          "generation: provider not found",
        ),
      ),
    ).toBe("所选服务商不可用");
    expect(
      translateSubmitError(
        callError(
          "Nodes.SubmitNodeTask",
          "generation: opaque internal failure",
        ),
      ),
    ).toBe("生成任务提交失败，请重试");
  });

  test("isMissingNode keeps exact prefix matching", () => {
    expect(
      isMissingNode(callError("Nodes.GetNode", "node: not found: node-1")),
    ).toBe(true);
    expect(
      isMissingNode(callError("Nodes.GetNode", "Node: not found")),
    ).toBe(false);
  });

  test("isRemovedAttachmentError keeps message matching", () => {
    expect(
      isRemovedAttachmentError(
        callError("Library.ListLibrary", "attachment was removed"),
      ),
    ).toBe(true);
    expect(
      isRemovedAttachmentError(
        callError("Library.ListLibrary", "attachment missing"),
      ),
    ).toBe(false);
  });
});

const libraryCases: readonly [string, string][] = [
  ["folder is not empty", "该文件夹不为空，请先移出或删除其中的内容"],
  ["folder cycle", "不能将文件夹移动到自身或其子目录下"],
  ["folder not found", "目标文件夹不存在或已被删除"],
  ["scope mismatch", "目标文件夹不属于当前资源库范围"],
  ["item not found", "该资源库条目不存在或已被删除"],
  ["saved prompt not found", "该已保存提示词不存在或已被删除"],
  ["asset has no metadata", "该成果没有可保存的生成信息"],
  [
    "attachment was removed",
    "部分勾选的参考图片已被移除，列表已刷新，请重新确认",
  ],
  ["name is required", "名称不能为空"],
  [
    "target node already has content",
    "目标节点已有内容，请拖入空节点或空白画布",
  ],
  ["already exists", "目标位置已存在同名内容"],
  ["asset service is unavailable", "素材服务暂不可用，请稍后重试"],
  [
    "node has non-terminal tasks",
    "该节点正在执行生成任务，请等待完成后再操作",
  ],
  ["generation version not found", "所选版本已不存在"],
  [
    "generation version output is incompatible",
    "该版本内容与节点类型不兼容",
  ],
];

describe("translateLibraryError", () => {
  for (const [message, expected] of libraryCases) {
    test(`maps ${message}`, () => {
      expect(translateLibraryError(new Error(`library: ${message}`))).toBe(
        expected,
      );
    });
  }

  test("uses the first matching library rule", () => {
    expect(
      translateLibraryError(
        new Error(
          "generation: node has non-terminal tasks; target node already has content; already exists",
        ),
      ),
    ).toBe("目标节点已有内容，请拖入空节点或空白画布");
    expect(
      translateLibraryError(
        new Error("node: node has non-terminal tasks; already exists"),
      ),
    ).toBe("目标位置已存在同名内容");
  });

  test("strips library scope prefixes case-insensitively", () => {
    const cases: readonly [string, string][] = [
      ["library: disk is full", "disk is full"],
      ["Library: disk is full", "disk is full"],
      ["NODE: disk is full", "disk is full"],
      ["asset:\tdisk is full", "disk is full"],
      ["project:  disk is full", "disk is full"],
      ["generation: disk is full", "disk is full"],
    ];

    for (const [message, expected] of cases) {
      expect(translateLibraryError(new Error(message))).toBe(expected);
    }
    expect(translateLibraryError(new Error("Library: "))).toBe("");
  });

  test("passes through unprefixed English messages unchanged", () => {
    expect(translateLibraryError(new Error("disk is full"))).toBe(
      "disk is full",
    );
  });

  test("uses the supplied or default fallback for missing readable messages", () => {
    expect(translateLibraryError(new Error(""))).toBe("资源库操作失败");
    expect(translateLibraryError(new Error("   "), "自定义失败")).toBe(
      "自定义失败",
    );
    expect(translateLibraryError("folder is not empty", "自定义失败")).toBe(
      "自定义失败",
    );
    expect(translateLibraryError({ message: "folder is not empty" })).toBe(
      "资源库操作失败",
    );
    expect(translateLibraryError(null, "自定义失败")).toBe("自定义失败");
    expect(translateLibraryError(undefined)).toBe("资源库操作失败");
  });
});

const taskActionCases: readonly [string, string][] = [
  ["task is busy", "任务正在处理中，请稍后再试"],
  ["task state conflict", "任务状态已更新"],
  ["task cannot be cancelled", "当前阶段无法取消任务"],
  ["task not found", "任务记录不存在或已被删除"],
  ["task has no remote id", "任务尚未同步到远端，暂时无法重新查询"],
  ["engine paused for quit", "应用正在准备退出，暂时无法操作任务"],
  ["engine is not started", "任务服务尚未就绪，请稍后重试"],
];

describe("translateTaskActionError", () => {
  for (const [message, expected] of taskActionCases) {
    test(`maps ${message}`, () => {
      expect(
        translateTaskActionError(new Error(`generation: ${message}`)),
      ).toBe(expected);
    });
  }

  test("uses the first matching task action rule", () => {
    expect(
      translateTaskActionError(
        new Error("generation: task state conflict; task is busy"),
      ),
    ).toBe("任务正在处理中，请稍后再试");
    expect(
      translateTaskActionError(
        new Error("node: task not found; task cannot be cancelled"),
      ),
    ).toBe("当前阶段无法取消任务");
  });

  test("strips task scope prefixes before applying the Chinese gate", () => {
    const cases: readonly [string, string][] = [
      ["generation: 所选模型不可用", "所选模型不可用"],
      ["node: 节点正在使用中", "节点正在使用中"],
      ["project: 项目已关闭", "项目已关闭"],
      ["GENERATION:\t所选模型不可用", "所选模型不可用"],
    ];

    for (const [message, expected] of cases) {
      expect(translateTaskActionError(new Error(message))).toBe(expected);
    }
  });

  test("falls back for English or empty messages after prefix stripping", () => {
    expect(
      translateTaskActionError(new Error("opaque internal failure")),
    ).toBe("任务操作失败，请重试");
    expect(
      translateTaskActionError(
        new Error("generation: opaque internal failure"),
      ),
    ).toBe("任务操作失败，请重试");
    expect(translateTaskActionError(new Error("generation: "))).toBe(
      "任务操作失败，请重试",
    );
    expect(translateTaskActionError(new Error(""))).toBe(
      "任务操作失败，请重试",
    );
    expect(translateTaskActionError(new Error("   "))).toBe(
      "任务操作失败，请重试",
    );
    expect(translateTaskActionError("task is busy")).toBe(
      "任务操作失败，请重试",
    );
    expect(translateTaskActionError(null)).toBe("任务操作失败，请重试");
  });
});

const submitCases: readonly [string, string][] = [
  ["node has non-terminal tasks", "节点已有未结束的生成任务"],
  ["execution driver unavailable", "所选模型的执行服务不可用"],
  ["provider not found", "所选服务商不可用"],
  ["driver conflict", "所选模型的执行服务正忙，请稍后重试"],
  ["draft revision conflict", "节点配置已更新，请重新提交"],
  ["task engine paused for quit", "应用正在准备退出，暂时无法提交任务"],
  ["task engine is not started", "任务服务尚未就绪，请稍后重试"],
  ["generation service is unavailable", "生成服务不可用，请稍后重试"],
  ["node not found", "节点已不存在"],
];

describe("translateSubmitError", () => {
  for (const [message, expected] of submitCases) {
    test(`maps ${message}`, () => {
      expect(translateSubmitError(new Error(`generation: ${message}`))).toBe(
        expected,
      );
    });
  }

  test("uses the first matching submit rule", () => {
    expect(
      translateSubmitError(
        new Error(
          "generation: node has non-terminal tasks; execution driver unavailable",
        ),
      ),
    ).toBe("节点已有未结束的生成任务");
    expect(
      translateSubmitError(
        new Error("provider not found; driver conflict"),
      ),
    ).toBe("所选服务商不可用");
  });

  test("strips submit scope prefixes before applying the Chinese gate", () => {
    const cases: readonly [string, string][] = [
      ["generation: 所选模型不可用", "所选模型不可用"],
      ["node: 请选择本项目媒体素材", "请选择本项目媒体素材"],
      ["project: 项目已关闭", "项目已关闭"],
      ["NODE:\t请选择本项目媒体素材", "请选择本项目媒体素材"],
    ];

    for (const [message, expected] of cases) {
      expect(translateSubmitError(new Error(message))).toBe(expected);
    }
  });

  test("falls back for English, empty, or non-Error failures", () => {
    expect(translateSubmitError(new Error("opaque internal failure"))).toBe(
      "生成任务提交失败，请重试",
    );
    expect(
      translateSubmitError(new Error("generation: opaque internal failure")),
    ).toBe("生成任务提交失败，请重试");
    expect(translateSubmitError(new Error("generation: "))).toBe(
      "生成任务提交失败，请重试",
    );
    expect(translateSubmitError(new Error(""))).toBe(
      "生成任务提交失败，请重试",
    );
    expect(translateSubmitError(new Error("   "))).toBe(
      "生成任务提交失败，请重试",
    );
    expect(translateSubmitError("node not found")).toBe(
      "生成任务提交失败，请重试",
    );
    expect(translateSubmitError(null)).toBe(
      "生成任务提交失败，请重试",
    );
  });
});

describe("isMissingNode", () => {
  test("matches only the exact lowercase prefix at the start of the message", () => {
    expect(isMissingNode(new Error("node: not found"))).toBe(true);
    expect(isMissingNode(new Error("node: not found: node-1"))).toBe(true);
    expect(isMissingNode(new Error("node: not foundish"))).toBe(true);
    expect(isMissingNode(new Error("Node: not found"))).toBe(false);
    expect(isMissingNode(new Error(" node: not found"))).toBe(false);
    expect(isMissingNode(new Error("node: missing"))).toBe(false);
    expect(isMissingNode("node: not found")).toBe(false);
    expect(isMissingNode(null)).toBe(false);
  });
});

describe("isRevisionConflict", () => {
  test("matches standalone and draft revision conflicts case-insensitively", () => {
    expect(isRevisionConflict("draft revision conflict")).toBe(true);
    expect(isRevisionConflict("REVISION CONFLICT")).toBe(true);
    expect(isRevisionConflict("node: revision conflict: revision 4")).toBe(
      true,
    );
    expect(isRevisionConflict("Draft Revision Conflict")).toBe(true);
    expect(isRevisionConflict("draft conflict")).toBe(false);
    expect(isRevisionConflict("")).toBe(false);
  });
});

describe("isRemovedAttachmentError", () => {
  test("matches removed or unavailable attachment errors by message", () => {
    expect(
      isRemovedAttachmentError(new Error("attachment was removed")),
    ).toBe(true);
    expect(
      isRemovedAttachmentError(new Error("ATTACHMENT WAS REMOVED")),
    ).toBe(true);
    expect(isRemovedAttachmentError(new Error("部分附件已移除"))).toBe(true);
    expect(isRemovedAttachmentError(new Error("参考素材不可用"))).toBe(true);
    expect(isRemovedAttachmentError(new Error("attachment missing"))).toBe(
      false,
    );
    expect(isRemovedAttachmentError(new Error("已 移 除"))).toBe(false);
    expect(isRemovedAttachmentError("attachment was removed")).toBe(false);
    expect(isRemovedAttachmentError(null)).toBe(false);
  });
});
