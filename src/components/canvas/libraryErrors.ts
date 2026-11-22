const errorMatchers: readonly [RegExp, string][] = [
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
  [/node has non-terminal tasks/i, "该节点正在执行生成任务，请等待完成后再操作"],
  [/generation version not found/i, "所选版本已不存在"],
  [
    /generation version output is incompatible/i,
    "该版本内容与节点类型不兼容",
  ],
];

/**
 * Maps raw Go service errors from library and node placement operations to
 * user-facing Chinese messages without exposing internal prefixes or IDs.
 */
export function translateLibraryError(
  error: unknown,
  fallback = "资源库操作失败",
): string {
  const raw = error instanceof Error ? error.message.trim() : "";
  if (!raw) return fallback;
  for (const [pattern, localized] of errorMatchers) {
    if (pattern.test(raw)) return localized;
  }
  return raw.replace(/^(library|node|asset|project|generation):\s*/i, "");
}

const inputModes: Record<string, string> = {
  "text-to-image": "文生图",
  "image-reference": "图片参考",
  "text-to-video": "文生视频",
  "first-frame": "首帧图生视频",
  "first-last-frame": "首尾帧图生视频",
  "omni-reference": "全能参考",
  tts: "语音合成",
  "text-to-speech": "语音合成",
  music: "音乐生成",
  text: "文本生成",
  reference: "参考生成",
};

/**
 * Formats an input mode identifier into its user-facing Chinese label.
 */
export function inputModeLabel(mode: string): string {
  const normalized = mode.trim();
  if (!normalized) return "默认模式";
  return inputModes[normalized] ?? normalized;
}
