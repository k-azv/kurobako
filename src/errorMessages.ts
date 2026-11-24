/**
 * Centralizes user-facing translation of MyGo CallError.message text.
 * Library operations may pass through unknown English text, while task and
 * submit operations only pass unknown text containing Chinese characters.
 */
type ErrorMatcher = readonly [RegExp, string];

function rawErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message.trim() : "";
}

function matchErrorMessage(
  raw: string,
  matchers: readonly ErrorMatcher[],
): string | undefined {
  for (const [pattern, localized] of matchers) {
    if (pattern.test(raw)) {
      return localized;
    }
  }
  return undefined;
}

const libraryErrorMatchers: readonly ErrorMatcher[] = [
  [/folder is not empty/i, "该文件夹不为空，请先移出或删除其中的内容"],
  [/folder cycle/i, "不能将文件夹移动到自身或其子目录下"],
  [/folder not found/i, "目标文件夹不存在或已被删除"],
  [/scope mismatch/i, "目标文件夹不属于当前资源库范围"],
  [/item not found/i, "该资源库条目不存在或已被删除"],
  [/saved prompt not found/i, "该已保存提示词不存在或已被删除"],
  [/asset has no metadata/i, "该成果没有可保存的生成信息"],
  [
    /attachment was removed/i,
    "部分勾选的参考图片已被移除，列表已刷新，请重新确认",
  ],
  [/name is required/i, "名称不能为空"],
  [
    /target node already has content/i,
    "目标节点已有内容，请拖入空节点或空白画布",
  ],
  [/already exists/i, "目标位置已存在同名内容"],
  [/asset service is unavailable/i, "素材服务暂不可用，请稍后重试"],
  [
    /node has non-terminal tasks/i,
    "该节点正在执行生成任务，请等待完成后再操作",
  ],
  [/generation version not found/i, "所选版本已不存在"],
  [
    /generation version output is incompatible/i,
    "该版本内容与节点类型不兼容",
  ],
];

const taskActionErrorMatchers: readonly ErrorMatcher[] = [
  [/task is busy/i, "任务正在处理中，请稍后再试"],
  [/task state conflict/i, "任务状态已更新"],
  [/task cannot be cancelled/i, "当前阶段无法取消任务"],
  [/task not found/i, "任务记录不存在或已被删除"],
  [/task has no remote id/i, "任务尚未同步到远端，暂时无法重新查询"],
  [/engine paused for quit/i, "应用正在准备退出，暂时无法操作任务"],
  [/engine is not started/i, "任务服务尚未就绪，请稍后重试"],
];

const submitErrorMatchers: readonly ErrorMatcher[] = [
  [/node has non-terminal tasks/i, "节点已有未结束的生成任务"],
  [/execution driver unavailable/i, "所选模型的执行服务不可用"],
  [/provider not found/i, "所选服务商不可用"],
  [/driver conflict/i, "所选模型的执行服务正忙，请稍后重试"],
  [/draft revision conflict/i, "节点配置已更新，请重新提交"],
  [/task engine paused for quit/i, "应用正在准备退出，暂时无法提交任务"],
  [/task engine is not started/i, "任务服务尚未就绪，请稍后重试"],
  [/generation service is unavailable/i, "生成服务不可用，请稍后重试"],
  [/node not found/i, "节点已不存在"],
];

const taskScopePrefix = /^(generation|node|project):\s*/i;
const chineseText = /[\u4e00-\u9fff]/;

function translateGatedError(
  error: unknown,
  matchers: readonly ErrorMatcher[],
  fallback: string,
): string {
  const raw = rawErrorMessage(error);
  if (!raw) {
    return fallback;
  }
  const localized = matchErrorMessage(raw, matchers);
  if (localized !== undefined) {
    return localized;
  }
  const stripped = raw.replace(taskScopePrefix, "");
  return chineseText.test(stripped) ? stripped : fallback;
}

/**
 * Maps raw Go service errors from library and node placement operations to
 * user-facing Chinese messages without exposing internal prefixes or IDs.
 */
export function translateLibraryError(
  error: unknown,
  fallback = "资源库操作失败",
): string {
  const raw = rawErrorMessage(error);
  if (!raw) {
    return fallback;
  }
  const localized = matchErrorMessage(raw, libraryErrorMatchers);
  if (localized !== undefined) {
    return localized;
  }
  return raw.replace(/^(library|node|asset|project|generation):\s*/i, "");
}

export function translateTaskActionError(error: unknown): string {
  return translateGatedError(
    error,
    taskActionErrorMatchers,
    "任务操作失败，请重试",
  );
}

export function translateSubmitError(error: unknown): string {
  return translateGatedError(
    error,
    submitErrorMatchers,
    "生成任务提交失败，请重试",
  );
}

export function isMissingNode(error: unknown): boolean {
  return error instanceof Error && error.message.startsWith("node: not found");
}

export function isRevisionConflict(message: string): boolean {
  return /draft revision conflict|revision conflict/i.test(message);
}

export function isRemovedAttachmentError(error: unknown): boolean {
  return (
    error instanceof Error &&
    /attachment was removed|已移除|不可用/i.test(error.message)
  );
}
