import type { ArchivedPromptToken, PromptToken } from "@/api/client";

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
  return tokens
    .map((token) =>
      token.type === "ref" ? `@${token.fallback_label || "参考"}` : (token.text ?? ""),
    )
    .join("");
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

export function resolveArchivedPromptRef(
  token: ArchivedPromptToken,
  inputsBySlotIndex: ReadonlyMap<number, ArchivedPromptSlotLike>,
): ResolvedArchivedPromptRef {
  const rawIndex = token.slot_index;
  const hasSlotIndex = typeof rawIndex === "number" && rawIndex >= 0;
  const input = hasSlotIndex ? inputsBySlotIndex.get(rawIndex) : undefined;
  const valid = Boolean(input && !input.removed);
  const inputStem = input ? stripFileExtension(input.name) : "";
  const fallback = (token.fallback_label ?? "").trim();
  const label = valid ? inputStem || fallback || "参考" : fallback || inputStem || "已失效参考";
  return {
    label,
    valid,
    slotIndex: hasSlotIndex ? rawIndex : null,
  };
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

export function parseStructuredPromptPasteHTML(html: string): PromptToken[] | null {
  if (typeof DOMParser === "undefined") return null;
  const parsed = new DOMParser().parseFromString(html, "text/html");
  const tokens: PromptToken[] = [];
  let foundRef = false;

  const pushNewlineIfNeeded = () => {
    const last = tokens[tokens.length - 1];
    if (!last) return;
    if (last.type === "text" && (last.text ?? "").endsWith("\n")) return;
    tokens.push({ type: "text", text: "\n" });
  };

  const walk = (node: globalThis.Node) => {
    if (node.nodeType === 3) {
      const text = (node.textContent ?? "").replace(/\r\n?/g, "\n");
      if (text) tokens.push({ type: "text", text });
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
        foundRef = true;
        tokens.push({ type: "ref", slot_id: slotID, fallback_label: fallbackLabel });
      }
      return;
    }
    if (tag === "BR") {
      tokens.push({ type: "text", text: "\n" });
      return;
    }
    if (PASTE_BLOCK_TAGS.has(tag)) pushNewlineIfNeeded();
    for (const child of Array.from(element.childNodes)) {
      walk(child);
    }
  };

  for (const child of Array.from(parsed.body.childNodes)) {
    walk(child);
  }
  return foundRef ? tokens : null;
}
