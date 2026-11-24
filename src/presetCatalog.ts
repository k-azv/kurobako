import rawCatalog from "../internal/generation/preset_catalog.json";

export type SiteID = "cn" | "intl";

export type PresetSite = {
  id: SiteID;
  label: string;
  baseURL: string;
};

function isSiteID(value: string): value is SiteID {
  return value === "cn" || value === "intl";
}

const catalog = rawCatalog.preset;
const libraryLabels: Record<string, string> =
  catalog.input_modes.library_labels;

const knownSites: PresetSite[] = catalog.sites.map((site) => {
  if (!isSiteID(site.id)) {
    throw new Error(`未知预设站点 ${site.id}`);
  }
  return {
    id: site.id,
    label: site.label,
    baseURL: site.base_url,
  };
});
const fallbackSite = knownSites[0];
if (!fallbackSite) {
  throw new Error("预设目录缺少站点");
}

export const presetID = catalog.id;
export const presetName = catalog.name;
export const sites: readonly PresetSite[] = knownSites;
export const defaultSite: SiteID =
  knownSites.find((site) => site.id === catalog.default_site)?.id ??
  fallbackSite.id;
export const protocols = catalog.text_protocols.map((protocol) => ({
  value: protocol.id,
  label: protocol.label,
}));
export const defaultTextProtocol = catalog.default_text_protocol;

export function normalizeSiteID(value: string | undefined): SiteID {
  return knownSites.find((site) => site.id === value)?.id ?? defaultSite;
}

export function siteBaseURL(siteID: string): string {
  return knownSites.find((site) => site.id === siteID)?.baseURL ?? "";
}

export function protocolLabel(value: string): string {
  return protocols.find((protocol) => protocol.value === value)?.label ?? value;
}

/**
 * Formats a stored input mode identifier for library and saved-prompt views.
 */
export function inputModeLabel(mode: string): string {
  const normalized = mode.trim();
  if (!normalized) return catalog.input_modes.default_library_label;
  return libraryLabels[normalized] ?? normalized;
}
