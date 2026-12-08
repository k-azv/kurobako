import { type ProviderSummary } from "@/mygo";
import { translateProviderError } from "@/lib/errorMessages";
import {
  defaultSite,
  defaultTextProtocol,
  normalizeSiteID,
  presetID,
  siteBaseURL,
  type SiteID,
} from "@/lib/presetCatalog";

export type ProviderForm = {
  name: string;
  track: "media" | "text";
  presetID: string;
  siteID: SiteID;
  protocol: string;
  baseURL: string;
  manualModels: string[];
};

export const emptyForm: ProviderForm = {
  name: "",
  track: "media",
  presetID,
  siteID: defaultSite,
  protocol: defaultTextProtocol,
  baseURL: "",
  manualModels: [],
};

export function formFromProvider(provider: ProviderSummary): ProviderForm {
  return {
    name: provider.name,
    track: provider.track === "text" ? "text" : "media",
    presetID: provider.preset_id === presetID ? presetID : "",
    siteID: normalizeSiteID(provider.site_id),
    protocol: provider.protocol || defaultTextProtocol,
    baseURL: provider.base_url,
    manualModels: [...provider.manual_models],
  };
}

export function providerFormsEqual(left: ProviderForm, right: ProviderForm): boolean {
  return (
    left.name === right.name &&
    left.track === right.track &&
    left.presetID === right.presetID &&
    left.siteID === right.siteID &&
    left.protocol === right.protocol &&
    left.baseURL === right.baseURL &&
    left.manualModels.length === right.manualModels.length &&
    left.manualModels.every((model, index) => model === right.manualModels[index])
  );
}

export function providerEffectiveBaseURL(form: ProviderForm): string {
  const explicit = form.baseURL.trim();
  if (explicit) return normalizeBaseURL(explicit);
  return form.presetID === presetID ? siteBaseURL(form.siteID) : "";
}

export function normalizeBaseURL(value: string): string {
  const trimmed = value.trim().replace(/\/+$/, "");
  if (!trimmed) return "";
  try {
    const parsed = new URL(trimmed);
    if (!["http:", "https:"].includes(parsed.protocol)) return trimmed;
    return `${parsed.protocol}//${parsed.host}${parsed.pathname.replace(/\/+$/, "")}`;
  } catch {
    return trimmed;
  }
}

export function message(error: unknown): string {
  return translateProviderError(error);
}
