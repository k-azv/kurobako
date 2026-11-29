import { describe, expect, test } from "bun:test";
import {
  promptDocumentToText,
  promptTextToDocument,
} from "@/features/configuration/promptDocument";

describe("promptDocument", () => {
  test("round-trips empty lines and trailing newlines", () => {
    for (const value of [
      "",
      "单行提示词",
      "第一行\n第二行",
      "\n",
      "\n\n",
      "开头空行\n\n正文\n",
      "末尾两个换行\n\n",
      "\r\n混合\r换行\r\n",
    ]) {
      const document = promptTextToDocument(value);
      expect(promptDocumentToText(document)).toBe(
        value.replace(/\r\n?/g, "\n"),
      );
    }
  });

  test("keeps hard breaks inside paragraphs", () => {
    const document = {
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
    };

    expect(promptDocumentToText(document)).toBe("前段\n后段\n");
  });
});
