import { describe, expect, test } from "bun:test";
import {
  defaultSite,
  defaultTextProtocol,
  normalizeSiteID,
  presetID,
  presetName,
  protocolLabel,
  protocols,
  siteBaseURL,
  sites,
} from "@/lib/presetCatalog";

describe("preset catalog", () => {
  test("exposes the MiniMax preset identity and ordered sites", () => {
    expect(presetID).toBe("minimax");
    expect(presetName).toBe("MiniMax");
    expect(sites).toEqual([
      { id: "cn", baseURL: "https://api.minimaxi.com" },
      { id: "intl", baseURL: "https://api.minimax.io" },
    ]);
    expect(defaultSite).toBe("cn");
    expect(siteBaseURL("cn")).toBe("https://api.minimaxi.com");
    expect(siteBaseURL("intl")).toBe("https://api.minimax.io");
    expect(siteBaseURL("unknown")).toBe("");
    expect(normalizeSiteID("intl")).toBe("intl");
    expect(normalizeSiteID("unknown")).toBe("cn");
    expect(normalizeSiteID(undefined)).toBe("cn");
  });

  test("exposes ordered text protocols and their labels", () => {
    expect(protocols).toEqual([
      { value: "openai_chat", label: "OpenAI Chat Completions" },
      { value: "openai_responses", label: "OpenAI Responses" },
      { value: "anthropic_messages", label: "Anthropic Messages" },
      { value: "google_gemini", label: "Google Gemini" },
    ]);
    expect(defaultTextProtocol).toBe("openai_chat");
    for (const protocol of protocols) expect(protocolLabel(protocol.value)).toBe(protocol.label);
    expect(protocolLabel("custom-protocol")).toBe("custom-protocol");
  });
});
