import type { ArchivedPromptToken, PromptToken } from "@/api/client";
import { activeMessages } from "@/lib/i18n";

export const EMPTY_PROMPT_TOKENS: PromptToken[] = [];

export function promptTokensFromText(text: string): PromptToken[] {
  return text === "" ? [] : [{ type: "text", text }];
}

export function promptTokensEqual(
  left: readonly PromptToken[],
  right: readonly PromptToken[],
): boolean {
  if (left === right) return true;
  if (left.length !== right.length) return false;
  return left.every((token, index) => {
    const other = right[index]!;
    return (
      token.type === other.type &&
      (token.text ?? "") === (other.text ?? "") &&
      (token.slot_id ?? "") === (other.slot_id ?? "") &&
      (token.fallback_label ?? "") === (other.fallback_label ?? "")
    );
  });
}

/** 仅拼接文本 token；引用由服务商驱动在提交时编译 */
export function promptTokensPlainText(tokens: readonly PromptToken[]): string {
  return tokens
    .filter((token) => token.type === "text")
    .map((token) => token.text ?? "")
    .join("");
}

/** 编辑器投影：引用 token 以 @快照名 展示 */
export function promptTokensDisplayText(tokens: readonly PromptToken[]): string {
  const fallback = activeMessages().sharedPromptRefFallback();
  return tokens
    .map((token) =>
      token.type === "ref" ? `@${token.fallback_label || fallback}` : (token.text ?? ""),
    )
    .join("");
}

/** 结构化比较键，不使用本地化回退标签，保证切换界面语言不改变差异判定 */
export function promptTokensComparisonKey(tokens: readonly PromptToken[]): string {
  return JSON.stringify(
    tokens.map((token) =>
      token.type === "ref" ? ["ref", token.fallback_label ?? ""] : ["text", token.text ?? ""],
    ),
  );
}

export function promptTokensHaveContent(tokens: readonly PromptToken[]): boolean {
  return tokens.some(
    (token) => token.type === "ref" || (token.type === "text" && (token.text ?? "").trim() !== ""),
  );
}

export function archivedPromptTokensFromText(text: string): ArchivedPromptToken[] {
  return text === "" ? [] : [{ type: "text", text }];
}

export function stripFileExtension(name: string): string {
  const trimmed = name.trim();
  if (!trimmed) return "";
  const dot = trimmed.lastIndexOf(".");
  if (dot <= 0 || dot === trimmed.length - 1) return trimmed;
  const ext = trimmed.slice(dot + 1);
  if (!/^[A-Za-z0-9]{1,10}$/.test(ext)) return trimmed;
  return trimmed.slice(0, dot).trim() || trimmed;
}

export function isUnnamedDefaultAssetStem(stem: string): boolean {
  return stem === "" || /^kurobako-clipboard-/i.test(stem) || /^media-\d+$/i.test(stem);
}

export interface ArchivedPromptSlotLike {
  readonly slot_index: number;
  readonly name: string;
  readonly removed?: boolean;
}

export interface ResolvedArchivedPromptRef {
  readonly label: string;
  readonly valid: boolean;
  readonly slotIndex: number | null;
}

function archivedPromptRefParts(
  token: ArchivedPromptToken,
  inputsBySlotIndex: ReadonlyMap<number, ArchivedPromptSlotLike>,
) {
  const rawIndex = token.slot_index;
  const hasSlotIndex = typeof rawIndex === "number" && rawIndex >= 0;
  const input = hasSlotIndex ? inputsBySlotIndex.get(rawIndex) : undefined;
  const valid = Boolean(input && !input.removed);
  const inputStem = input ? stripFileExtension(input.name) : "";
  const readableInputStem = isUnnamedDefaultAssetStem(inputStem) ? "" : inputStem;
  const fallback = (token.fallback_label ?? "").trim();
  const rawLabel = valid
    ? readableInputStem || fallback || inputStem
    : fallback || readableInputStem || inputStem;
  return { valid, rawLabel, slotIndex: hasSlotIndex ? rawIndex : null };
}

export function resolveArchivedPromptRef(
  token: ArchivedPromptToken,
  inputsBySlotIndex: ReadonlyMap<number, ArchivedPromptSlotLike>,
): ResolvedArchivedPromptRef {
  const { valid, rawLabel, slotIndex } = archivedPromptRefParts(token, inputsBySlotIndex);
  const messages = activeMessages();
  const label =
    rawLabel ||
    (valid ? messages.sharedPromptRefFallback() : messages.sharedPromptRefInvalidFallback());
  return { label, valid, slotIndex };
}

/** 归档 token 的结构化比较键，缺失回退名时不依赖当前界面语言 */
export function archivedPromptTokensComparisonKey(
  tokens: readonly ArchivedPromptToken[],
  inputs?: readonly ArchivedPromptSlotLike[],
): string {
  const bySlot = new Map<number, ArchivedPromptSlotLike>();
  if (inputs) {
    for (const input of inputs) {
      bySlot.set(input.slot_index, input);
    }
  }
  return JSON.stringify(
    tokens.map((token) =>
      token.type === "ref"
        ? ["ref", archivedPromptRefParts(token, bySlot).rawLabel]
        : ["text", token.text ?? ""],
    ),
  );
}

export function archivedPromptTokensDisplayText(
  tokens: readonly ArchivedPromptToken[],
  inputs?: readonly ArchivedPromptSlotLike[],
): string {
  const bySlot = new Map<number, ArchivedPromptSlotLike>();
  if (inputs) {
    for (const input of inputs) {
      bySlot.set(input.slot_index, input);
    }
  }
  return tokens
    .map((token) => {
      if (token.type === "ref") {
        return `@${resolveArchivedPromptRef(token, bySlot).label}`;
      }
      return token.text ?? "";
    })
    .join("");
}

export function archivedPromptTokensHaveContent(tokens: readonly ArchivedPromptToken[]): boolean {
  return tokens.some(
    (token) => token.type === "ref" || (token.type === "text" && (token.text ?? "").trim() !== ""),
  );
}

const PASTE_BLOCK_TAGS = new Set([
  "P",
  "DIV",
  "LI",
  "H1",
  "H2",
  "H3",
  "H4",
  "H5",
  "H6",
  "BLOCKQUOTE",
  "PRE",
]);

function hasBlockChild(element: Element): boolean {
  for (const child of Array.from(element.children)) {
    if (PASTE_BLOCK_TAGS.has(child.tagName.toUpperCase())) return true;
  }
  return false;
}

function isBlankTextOrComment(node: globalThis.Node): boolean {
  return node.nodeType === 8 || (node.nodeType === 3 && (node.textContent ?? "").trim() === "");
}

function isBlockElement(node: globalThis.Node | null): boolean {
  return Boolean(
    node && node.nodeType === 1 && PASTE_BLOCK_TAGS.has((node as Element).tagName.toUpperCase()),
  );
}

function isOnlyChildTrailingBreak(element: Element): boolean {
  if (element.classList.contains("ProseMirror-trailingBreak")) return true;
  const parent = element.parentElement;
  if (!parent || !PASTE_BLOCK_TAGS.has(parent.tagName.toUpperCase())) return false;
  for (const sibling of Array.from(parent.childNodes)) {
    if (sibling === element) continue;
    if (sibling.nodeType === 3 && (sibling.textContent ?? "").trim() === "") continue;
    return false;
  }
  return true;
}

export function parseStructuredPromptPasteHTML(html: string): PromptToken[] | null {
  if (typeof DOMParser === "undefined") return null;
  const parsed = new DOMParser().parseFromString(html, "text/html");
  const tokens: PromptToken[] = [];
  let foundRef = false;
  let started = false;
  let pendingBreak = false;

  const flushBreakIfNeeded = () => {
    if (!pendingBreak) return;
    tokens.push({ type: "text", text: "\n" });
    pendingBreak = false;
  };

  const walkChildren = (parent: Element, inBlockContainer: boolean) => {
    const children = Array.from(parent.childNodes);
    if (!inBlockContainer) {
      for (const child of children) {
        walk(child);
      }
      return;
    }
    const hasFollowingBlock = Array.from<boolean>({ length: children.length });
    let nextIsBlock = false;
    for (let index = children.length - 1; index >= 0; index -= 1) {
      const child = children[index]!;
      hasFollowingBlock[index] = nextIsBlock;
      if (!isBlankTextOrComment(child)) {
        nextIsBlock = isBlockElement(child);
      }
    }
    let prevIsBlock = false;
    for (let index = 0; index < children.length; index += 1) {
      const child = children[index]!;
      if (child.nodeType === 8) continue;
      if (child.nodeType === 3 && (child.textContent ?? "").trim() === "") {
        if (prevIsBlock || hasFollowingBlock[index]) continue;
      }
      walk(child);
      if (!isBlankTextOrComment(child)) {
        prevIsBlock = isBlockElement(child);
      }
    }
  };

  const walk = (node: globalThis.Node) => {
    if (node.nodeType === 3) {
      const text = (node.textContent ?? "").replace(/\r\n?/g, "\n");
      if (!text) return;
      flushBreakIfNeeded();
      started = true;
      tokens.push({ type: "text", text });
      return;
    }
    if (node.nodeType !== 1) return;
    const element = node as Element;
    const tag = element.tagName.toUpperCase();
    if (tag === "SCRIPT" || tag === "STYLE") return;
    if (element.hasAttribute("data-prompt-ref")) {
      const slotID = element.getAttribute("data-slot-id") ?? element.getAttribute("slotid") ?? "";
      const fallbackLabel =
        element.getAttribute("data-fallback-label") ??
        element.getAttribute("fallbacklabel") ??
        element.textContent?.trim() ??
        "";
      if (slotID || fallbackLabel) {
        flushBreakIfNeeded();
        started = true;
        foundRef = true;
        tokens.push({ type: "ref", slot_id: slotID, fallback_label: fallbackLabel });
      }
      return;
    }
    if (tag === "BR") {
      if (isOnlyChildTrailingBreak(element)) return;
      flushBreakIfNeeded();
      started = true;
      tokens.push({ type: "text", text: "\n" });
      return;
    }
    if (PASTE_BLOCK_TAGS.has(tag)) {
      const nestedBlocks = hasBlockChild(element);
      if (nestedBlocks) {
        if (started && !pendingBreak) pendingBreak = true;
        walkChildren(element, true);
        if (started) pendingBreak = true;
        return;
      }
      if (pendingBreak) {
        tokens.push({ type: "text", text: "\n" });
        pendingBreak = false;
      } else if (started) {
        tokens.push({ type: "text", text: "\n" });
      }
      started = true;
      walkChildren(element, false);
      pendingBreak = true;
      return;
    }
    walkChildren(element, false);
  };

  walkChildren(parsed.body, hasBlockChild(parsed.body));
  return foundRef ? tokens : null;
}
