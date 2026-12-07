import { describe, expect, test } from "bun:test";
import {
  isMissingNode,
  isRemovedAttachmentError,
  isRevisionConflict,
  translateLibraryError,
  translateSubmitError,
  translateTaskActionError,
} from "@/lib/errorMessages";

const err = (msg: string) => new Error(msg);
const ce = (method: string, msg: string) => Object.assign(err(msg), { name: "CallError", method });
const lib = (msg: unknown, fb?: string) => translateLibraryError(msg, fb);
const task = (msg: unknown) => translateTaskActionError(msg);
const sub = (msg: unknown) => translateSubmitError(msg);
const fns = { lib, task, sub } as const;

test("CallError contracts", () => {
  expect(lib(ce("Library.DeleteItem", "library: item not found"))).toBe(
    "该资源库条目不存在或已被删除",
  );
  expect(lib(ce("Assets.GetAsset", "asset: disk is full"))).toBe("disk is full");
  expect(task(ce("Generation.RefreshTask", "generation: task not found"))).toBe(
    "任务记录不存在或已被删除",
  );
  expect(task(ce("Generation.RefreshTask", "generation: opaque"))).toBe("任务操作失败，请重试");
  expect(sub(ce("Nodes.SubmitNodeTask", "generation: provider not found"))).toBe(
    "所选服务商不可用",
  );
  expect(sub(ce("Nodes.SubmitNodeTask", "generation: opaque"))).toBe("生成任务提交失败，请重试");
  expect(isMissingNode(ce("Nodes.GetNode", "node: not found: node-1"))).toBe(true);
  expect(isMissingNode(ce("Nodes.GetNode", "Node: not found"))).toBe(false);
  expect(isRemovedAttachmentError(ce("Library.List", "attachment was removed"))).toBe(true);
  expect(isRemovedAttachmentError(ce("Library.List", "attachment missing"))).toBe(false);
});

describe("error message translation rules", () => {
  test.each([
    ["lib", "folder is not empty", "该文件夹不为空，请先移出或删除其中的内容"],
    ["lib", "folder cycle", "不能将文件夹移动到自身或其子目录下"],
    ["lib", "folder not found", "目标文件夹不存在或已被删除"],
    ["lib", "scope mismatch", "目标文件夹不属于当前资源库范围"],
    ["lib", "item not found", "该资源库条目不存在或已被删除"],
    ["lib", "saved prompt not found", "该已保存提示词不存在或已被删除"],
    ["lib", "asset has no metadata", "该成果没有可保存的生成信息"],
    ["lib", "attachment was removed", "部分勾选的参考图片已被移除，列表已刷新，请重新确认"],
    ["lib", "name is required", "名称不能为空"],
    ["lib", "target node already has content", "目标节点已有内容，请拖入空节点或空白画布"],
    ["lib", "already exists", "目标位置已存在同名内容"],
    ["lib", "asset service is unavailable", "素材服务暂不可用，请稍后重试"],
    ["lib", "node has non-terminal tasks", "该节点正在执行生成任务，请等待完成后再操作"],
    ["lib", "generation version not found", "所选版本已不存在"],
    ["lib", "generation version output is incompatible", "该版本内容与节点类型不兼容"],
    ["task", "task is busy", "任务正在处理中，请稍后再试"],
    ["task", "task state conflict", "任务状态已更新"],
    ["task", "task cannot be cancelled", "当前阶段无法取消任务"],
    ["task", "task not found", "任务记录不存在或已被删除"],
    ["task", "task has no remote id", "任务尚未同步到远端，暂时无法重新查询"],
    ["task", "engine paused for quit", "应用正在准备退出，暂时无法操作任务"],
    ["task", "engine is not started", "任务服务尚未就绪，请稍后重试"],
    ["sub", "node has non-terminal tasks", "节点已有未结束的生成任务"],
    ["sub", "execution driver unavailable", "所选模型的执行服务不可用"],
    ["sub", "provider not found", "所选服务商不可用"],
    ["sub", "driver conflict", "所选模型的执行服务正忙，请稍后重试"],
    ["sub", "draft revision conflict", "节点配置已更新，请重新提交"],
    ["sub", "task engine paused for quit", "应用正在准备退出，暂时无法提交任务"],
    ["sub", "task engine is not started", "任务服务尚未就绪，请稍后重试"],
    ["sub", "generation service is unavailable", "生成服务不可用，请稍后重试"],
    ["sub", "node not found", "节点已不存在"],
  ] as const)("%s: %s", (kind, msg, out) => {
    expect(fns[kind](err(`${kind === "lib" ? "library: " : "generation: "}${msg}`))).toBe(out);
  });
});

test("precedence, prefix stripping, Chinese gate, and fallbacks", () => {
  const m1 =
    "generation: node has non-terminal tasks; target node already has content; already exists";
  expect(lib(err(m1))).toBe("目标节点已有内容，请拖入空节点或空白画布");
  expect(lib(err("node: node has non-terminal tasks; already exists"))).toBe(
    "目标位置已存在同名内容",
  );
  for (const pfx of ["library: ", "Library: ", "NODE: ", "asset:\t", "project:  ", "generation: "])
    expect(lib(err(`${pfx}disk is full`))).toBe("disk is full");
  expect(lib(err("Library: "))).toBe("");
  expect(lib(err("disk is full"))).toBe("disk is full");
  expect(lib(err(""))).toBe("资源库操作失败");
  expect(lib(err("   "), "自定义失败")).toBe("自定义失败");
  expect(lib("folder is not empty", "自定义失败")).toBe("自定义失败");
  expect(lib({ message: "folder is not empty" })).toBe("资源库操作失败");
  expect(lib(null, "自定义失败")).toBe("自定义失败");
  expect(lib(undefined)).toBe("资源库操作失败");
  expect(task(err("generation: task state conflict; task is busy"))).toBe(
    "任务正在处理中，请稍后再试",
  );
  expect(task(err("node: task not found; task cannot be cancelled"))).toBe("当前阶段无法取消任务");
  const m2 = "generation: node has non-terminal tasks; execution driver unavailable";
  expect(sub(err(m2))).toBe("节点已有未结束的生成任务");
  expect(sub(err("provider not found; driver conflict"))).toBe("所选服务商不可用");
  const zh =
    "generation: 所选模型不可用|node: 节点正在使用中|project: 项目已关闭|GENERATION:\t所选模型不可用";
  for (const raw of zh.split("|")) {
    const out = raw.split(/[:\t ]+/)[1]!;
    expect(task(err(raw))).toBe(out);
    expect(sub(err(raw))).toBe(out);
  }
  const bad = ["opaque", "generation: opaque", "generation: ", "", "   "].map(err);
  for (const val of [...bad, "task is busy", null]) expect(task(val)).toBe("任务操作失败，请重试");
  for (const val of [...bad, "node not found", null])
    expect(sub(val)).toBe("生成任务提交失败，请重试");
});

test("error predicates match exact prefixes, conflict phrasing, and attachment removal", () => {
  for (const ok of ["node: not found", "node: not found: node-1", "node: not foundish"])
    expect(isMissingNode(err(ok))).toBe(true);
  for (const no of ["Node: not found", " node: not found", "node: missing"])
    expect(isMissingNode(err(no))).toBe(false);
  for (const raw of ["node: not found", null]) expect(isMissingNode(raw)).toBe(false);
  const rev =
    "draft revision conflict|REVISION CONFLICT|Draft Revision Conflict|node: revision conflict: revision 4";
  for (const ok of rev.split("|")) expect(isRevisionConflict(ok)).toBe(true);
  for (const no of ["draft conflict", ""]) expect(isRevisionConflict(no)).toBe(false);
  const att = "attachment was removed|ATTACHMENT WAS REMOVED|部分附件已移除|参考素材不可用";
  for (const ok of att.split("|")) expect(isRemovedAttachmentError(err(ok))).toBe(true);
  for (const val of [err("attachment missing"), err("已 移 除"), "attachment was removed", null])
    expect(isRemovedAttachmentError(val)).toBe(false);
});
