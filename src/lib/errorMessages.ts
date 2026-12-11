type ErrorMatcher = readonly [RegExp, string];

export function rawErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message.trim() : "";
}

function matchErrorMessage(raw: string, matchers: readonly ErrorMatcher[]): string | undefined {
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
  [/attachment was removed/i, "部分勾选的参考图片已被移除，列表已刷新，请重新确认"],
  [/name is required/i, "名称不能为空"],
  [/target node already has content/i, "目标节点已有内容，请拖入空节点或空白画布"],
  [/already exists/i, "目标位置已存在同名内容"],
  [/asset service is unavailable/i, "素材服务暂不可用，请稍后重试"],
  [/node has non-terminal tasks/i, "该节点正在执行生成任务，请等待完成后再操作"],
  [/generation version not found/i, "所选版本已不存在"],
  [/generation version output is incompatible/i, "该版本内容与节点类型不兼容"],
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
  [/config revision conflict/i, "节点配置已更新，请重新提交"],
  [/asset not ready/i, "素材尚未上传完成，请稍后重试"],
  [/task engine paused for quit/i, "应用正在准备退出，暂时无法提交任务"],
  [/task engine is not started/i, "任务服务尚未就绪，请稍后重试"],
  [/generation service is unavailable/i, "生成服务不可用，请稍后重试"],
  [/node not found/i, "节点已不存在"],
];

const remoteErrorMatchers: readonly ErrorMatcher[] = [
  [/\bloopback\b|non-loopback|非回环/i, "当前仅允许访问本机服务地址"],
  [
    /\bcontext deadline exceeded\b|\bi\/o timeout\b|\btimed out\b|\btimeout\b/i,
    "请求超时，请检查网络或服务地址",
  ],
  [
    /\bconnection refused\b|\bno such host\b|\bnetwork is unreachable\b|\bdial tcp\b|\bconnection reset by peer\b/i,
    "无法连接到服务地址",
  ],
  [/\bHTTP\s*401\b|\bstatus\s*401\b/i, "鉴权失败，请检查 API Key"],
  [/\bHTTP\s*402\b|\bstatus\s*402\b/i, "账号余额或额度不足"],
  [/\bHTTP\s*403\b|\bstatus\s*403\b/i, "当前账号无权限访问该服务"],
  [/\bHTTP\s*429\b|\bstatus\s*429\b/i, "请求过于频繁，请稍后重试"],
  [/\bHTTP\s*5\d{2}\b|\bstatus\s*5\d{2}\b/i, "远端服务暂时不可用，请稍后重试"],
  [
    /json:\s|cannot unmarshal|unexpected end of JSON|invalid character|unexpected EOF/i,
    "远端返回数据格式异常，请检查服务地址与协议",
  ],
  [/context canceled|request canceled/i, "请求已取消"],
];

const configurationErrorMatchers: readonly ErrorMatcher[] = [
  [/config revision conflict|revision conflict/i, "节点配置已更新，请重新提交"],
  [/node has non-terminal tasks/i, "节点已有未结束的生成任务"],
  [/provider has non-terminal tasks/i, "服务商仍有关联的未结束任务，暂时无法操作"],
  [/provider not found/i, "所选服务商不可用"],
  [/model not found/i, "所选模型不可用"],
  [/asset not ready/i, "素材尚未上传完成，请稍后重试"],
  [/asset not found/i, "素材不存在或已被删除"],
  [/selected version changed/i, "节点选中版本已变化，请重试"],
  [/node not found/i, "节点已不存在"],
  [/dynamic options are not supported/i, "当前模型不支持动态选项"],
  [/invalid provider configuration/i, "服务商配置无效"],
  [/provider configuration changed/i, "服务商配置已变更，请重试"],
  [/same-account confirmation|确认仍为同一账号/i, "更换密钥前需要确认仍为同一账号"],
  [/\brole\s*不能为空/i, "参考用途不能为空"],
  [/task engine is not started/i, "任务服务尚未就绪，请稍后重试"],
  [/engine paused for quit/i, "应用正在准备退出，暂时无法操作"],
  ...remoteErrorMatchers,
];

const providerErrorMatchers: readonly ErrorMatcher[] = [
  [/provider name already exists/i, "服务商名称已存在"],
  [/provider not found/i, "服务商不存在或已被删除"],
  [/provider has non-terminal tasks/i, "服务商仍有关联的未结束任务，暂时无法操作"],
  [/same-account confirmation|确认仍为同一账号/i, "更换密钥前需要确认仍为同一账号"],
  [/provider configuration changed/i, "服务商配置已变更，请重试"],
  [/invalid provider configuration/i, "服务商配置无效"],
  ...remoteErrorMatchers,
];

const chineseReasonPrefixes: readonly RegExp[] = [
  /^generation:\s*invalid provider configuration:\s*/i,
  /^generation:\s*provider has non-terminal tasks:\s*/i,
  /^generation:\s*provider api key change requires same-account confirmation:\s*/i,
];

const internalScopePrefix = /^(library|node|asset|project|generation|sqlite|platform):\s*/i;
const nestedScopeChain = /:\s*(library|node|asset|project|generation|sqlite|platform):.*$/i;
const residualScopePrefix = /^(library|node|asset|project|generation|sqlite|platform):/i;
const chineseCharacter = /[一-鿿]/;

const technicalPayloadPatterns: readonly RegExp[] = [
  /https?:\/\//i,
  /\bHTTP\s+\d{3}\b/i,
  /(\{|\[)\s*"[^"]+"\s*:/,
  /\b(dial tcp|SQLITE_|invalid character|context deadline exceeded|connection refused|no such host|status_code|base_resp|unexpected EOF)\b/i,
  /\b[a-z]+_[a-z0-9_]+\b/,
  /\b(?:sql|x509|tls|panic):/i,
];

function isSafeChineseMessage(message: string): boolean {
  return (
    chineseCharacter.test(message) &&
    !residualScopePrefix.test(message) &&
    !technicalPayloadPatterns.some((pattern) => pattern.test(message))
  );
}

function sanitizeErrorMessage(
  error: unknown,
  matchers: readonly ErrorMatcher[],
  fallback: string,
): string {
  const raw = rawErrorMessage(error);
  if (!raw) {
    return fallback;
  }
  for (const prefix of chineseReasonPrefixes) {
    if (!prefix.test(raw)) continue;
    const reason = raw.replace(prefix, "").trim().replace(/。$/, "");
    if (isSafeChineseMessage(reason)) {
      return reason;
    }
  }
  const localized = matchErrorMessage(raw, matchers);
  if (localized !== undefined) {
    return localized;
  }
  let stripped = raw;
  while (internalScopePrefix.test(stripped)) {
    stripped = stripped.replace(internalScopePrefix, "");
  }
  stripped = stripped.replace(nestedScopeChain, "").trim().replace(/。$/, "");
  return isSafeChineseMessage(stripped) ? stripped : fallback;
}

export function translateLibraryError(error: unknown, fallback = "资源库操作失败"): string {
  return sanitizeErrorMessage(
    error,
    [...libraryErrorMatchers, ...configurationErrorMatchers],
    fallback,
  );
}

export function translateTaskActionError(error: unknown): string {
  return sanitizeErrorMessage(
    error,
    [...taskActionErrorMatchers, ...remoteErrorMatchers],
    "任务操作失败，请重试",
  );
}

export function translateSubmitError(error: unknown): string {
  return sanitizeErrorMessage(
    error,
    [...submitErrorMatchers, ...remoteErrorMatchers],
    "生成任务提交失败，请重试",
  );
}

export function translateConfigurationError(error: unknown, fallback = "生成配置操作失败"): string {
  return sanitizeErrorMessage(error, configurationErrorMatchers, fallback);
}

export function translateProviderError(error: unknown, fallback = "服务商操作失败"): string {
  return sanitizeErrorMessage(error, providerErrorMatchers, fallback);
}

export function isMissingNode(error: unknown): boolean {
  return error instanceof Error && error.message.startsWith("node: not found");
}

export function isRevisionConflict(message: string): boolean {
  return /config revision conflict|revision conflict/i.test(message);
}

export function isRemovedAttachmentError(error: unknown): boolean {
  return /attachment was removed|已移除|不可用/i.test(rawErrorMessage(error));
}
