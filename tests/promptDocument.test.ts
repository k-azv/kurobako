import { getSchema } from "@tiptap/core";
import StarterKit from "@tiptap/starter-kit";
import { describe, expect, test } from "bun:test";
import {
  proseMirrorDocToText,
  promptTextToDocument,
} from "@/features/configuration/PromptEditor";

const schema = getSchema([StarterKit]);

describe("promptDocument", () => {
  test.each([
    "",
    "单行提示词",
    "第一行\n第二行",
    "\n",
    "\n\n",
    "开头空行\n\n正文\n",
    "末尾两个换行\n\n",
    "\r\n混合\r换行\r\n",
  ])("round-trips %j", (value) => {
    const doc = schema.nodeFromJSON(promptTextToDocument(value));
    expect(proseMirrorDocToText(doc)).toBe(value.replace(/\r\n?/g, "\n"));
  });

  test("keeps hard breaks inside paragraphs", () => {
    const doc = schema.nodeFromJSON({
      type: "doc",
      content: [
        {
          type: "paragraph",
          content: [
            { type: "text", text: "前段" },
            { type: "hardBreak" },
            { type: "text", text: "后段" },
          ],
        },
        { type: "paragraph" },
      ],
    });
    expect(proseMirrorDocToText(doc)).toBe("前段\n后段\n");
  });
});
