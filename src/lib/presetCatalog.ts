import rawCatalog from "../../internal/generation/preset_catalog.json";
import { activeMessages } from "@/lib/i18n";

export type SiteID = string;

export type PresetSite = {
  id: SiteID;
  baseURL: string;
};

const catalog = rawCatalog.preset;

const knownSites: PresetSite[] = catalog.sites.map((site) => {
  const id = site.id.trim();
  if (!id) {
    throw new Error(activeMessages().sharedPresetCatalogEmptySiteId());
  }
  return {
    id,
    baseURL: site.base_url,
  };
});
const fallbackSite = knownSites[0];
if (!fallbackSite) {
  throw new Error(activeMessages().sharedPresetCatalogMissingSite());
}

export const presetID = catalog.id;
export const presetName = catalog.name;
export const sites: readonly PresetSite[] = knownSites;
export const defaultSite: SiteID =
  knownSites.find((site) => site.id === catalog.default_site)?.id ?? fallbackSite.id;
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
