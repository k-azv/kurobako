import type { JSONContent } from "@tiptap/core";
import type { Node as ProseMirrorNode } from "@tiptap/pm/model";

export function promptTextToDocument(text: string): JSONContent {
  const lines = text.replace(/\r\n?/g, "\n").split("\n");
  return {
    type: "doc",
    content: lines.map((line) =>
      line
        ? {
            type: "paragraph",
            content: [{ type: "text", text: line }],
          }
        : { type: "paragraph" },
    ),
  };
}

export function promptDocumentToText(document: JSONContent): string {
  return (document.content ?? []).map(nodeText).join("\n");
}

// 直接遍历 ProseMirror 文档节点提取纯文本，避免每次按键构造整棵 JSON AST
export function proseMirrorDocToText(doc: ProseMirrorNode): string {
  const count = doc.childCount;
  if (count === 0) return "";
  if (count === 1) return proseMirrorBlockText(doc.firstChild!);
  const lines: string[] = [];
  for (let index = 0; index < count; index += 1) {
    lines.push(proseMirrorBlockText(doc.child(index)));
  }
  return lines.join("\n");
}

function proseMirrorBlockText(node: ProseMirrorNode): string {
  if (node.isText) return node.text ?? "";
  if (node.type.name === "hardBreak") return "\n";
  const count = node.childCount;
  if (count === 0) return "";
  if (count === 1 && node.firstChild?.isText) return node.firstChild.text ?? "";
  let result = "";
  for (let index = 0; index < count; index += 1) {
    result += proseMirrorBlockText(node.child(index));
  }
  return result;
}

function nodeText(node: JSONContent): string {
  if (node.type === "text") return node.text ?? "";
  if (node.type === "hardBreak") return "\n";
  return (node.content ?? []).map(nodeText).join("");
}
