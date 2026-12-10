import type { PromptToken } from "@/api/client";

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
