package generation

import (
	"bytes"
	_ "embed"
	"encoding/json"
	"fmt"
	"io"
	"net/url"
	"slices"
	"strings"
)

// PresetMiniMax is the official MiniMax preset registration key.
const PresetMiniMax = "minimax"

type presetSite struct {
	ID      string `json:"id"`
	Label   string `json:"label"`
	BaseURL string `json:"base_url"`
}

type presetTextProtocol struct {
	ID    string `json:"id"`
	Label string `json:"label"`
}

type presetInputModes struct {
	CatalogLabels      map[string]string `json:"catalog_labels"`
	LibraryLabels      map[string]string `json:"library_labels"`
	DefaultLibraryText string            `json:"default_library_label"`
}

type presetDefinition struct {
	ID                  string               `json:"id"`
	Name                string               `json:"name"`
	DefaultSite         string               `json:"default_site"`
	Sites               []presetSite         `json:"sites"`
	DefaultTextProtocol string               `json:"default_text_protocol"`
	TextProtocols       []presetTextProtocol `json:"text_protocols"`
	InputModes          presetInputModes     `json:"input_modes"`
}

type presetCatalog struct {
	Preset presetDefinition `json:"preset"`
}

//go:embed preset_catalog.json
var presetCatalogData []byte

var (
	presetCatalogValue presetCatalog
	minimaxSites       []presetSite
	textProtocolIDs    []string
)

func init() {
	catalog, err := parsePresetCatalog(presetCatalogData)
	if err != nil {
		panic(fmt.Sprintf("generation: preset_catalog.json: %v", err))
	}
	if err := validatePresetCatalog(catalog); err != nil {
		panic(fmt.Sprintf("generation: preset_catalog.json: %v", err))
	}
	presetCatalogValue = catalog
	minimaxSites = append([]presetSite(nil), catalog.Preset.Sites...)
	textProtocolIDs = make([]string, 0, len(catalog.Preset.TextProtocols))
	for _, protocol := range catalog.Preset.TextProtocols {
		textProtocolIDs = append(textProtocolIDs, protocol.ID)
	}
}

func minimaxSite(siteID string) (presetSite, bool) {
	for _, site := range minimaxSites {
		if site.ID == siteID {
			return site, true
		}
	}
	return presetSite{}, false
}

func validTextProtocol(protocol string) bool {
	return slices.Contains(textProtocolIDs, protocol)
}

// TextProtocols returns the ordered supported text protocol identifiers.
func TextProtocols() []string {
	return append([]string(nil), textProtocolIDs...)
}

func parsePresetCatalog(data []byte) (presetCatalog, error) {
	decoder := json.NewDecoder(bytes.NewReader(data))
	decoder.DisallowUnknownFields()
	var catalog presetCatalog
	if err := decoder.Decode(&catalog); err != nil {
		return presetCatalog{}, err
	}
	var extra any
	if err := decoder.Decode(&extra); err != io.EOF {
		if err == nil {
			return presetCatalog{}, fmt.Errorf("unexpected trailing JSON value")
		}
		return presetCatalog{}, err
	}
	return catalog, nil
}

func validatePresetCatalog(catalog presetCatalog) error {
	preset := catalog.Preset
	if preset.ID != PresetMiniMax {
		return fmt.Errorf("preset id %q does not match %q", preset.ID, PresetMiniMax)
	}
	if strings.TrimSpace(preset.Name) == "" {
		return fmt.Errorf("preset name is required")
	}
	siteIDs := map[string]bool{}
	for _, site := range preset.Sites {
		if strings.TrimSpace(site.ID) == "" || strings.TrimSpace(site.Label) == "" {
			return fmt.Errorf("site id and label are required")
		}
		if siteIDs[site.ID] {
			return fmt.Errorf("duplicate site %q", site.ID)
		}
		siteIDs[site.ID] = true
		parsed, err := url.Parse(site.BaseURL)
		if err != nil || parsed.Host == "" || (parsed.Scheme != "http" && parsed.Scheme != "https") {
			return fmt.Errorf("site %q has invalid base URL %q", site.ID, site.BaseURL)
		}
	}
	if !siteIDs[preset.DefaultSite] {
		return fmt.Errorf("default site %q is not listed", preset.DefaultSite)
	}
	protocolIDs := make([]string, 0, len(preset.TextProtocols))
	for _, protocol := range preset.TextProtocols {
		if strings.TrimSpace(protocol.ID) == "" || strings.TrimSpace(protocol.Label) == "" {
			return fmt.Errorf("text protocol id and label are required")
		}
		protocolIDs = append(protocolIDs, protocol.ID)
	}
	wantProtocols := []string{
		ProtocolOpenAIChat,
		ProtocolOpenAIResponses,
		ProtocolAnthropicMessages,
		ProtocolGoogleGemini,
	}
	if !slices.Equal(protocolIDs, wantProtocols) {
		return fmt.Errorf("text protocols %v do not match %v", protocolIDs, wantProtocols)
	}
	if preset.DefaultTextProtocol != ProtocolOpenAIChat {
		return fmt.Errorf("default text protocol %q does not match %q", preset.DefaultTextProtocol, ProtocolOpenAIChat)
	}

	catalogLabels := preset.InputModes.CatalogLabels
	coveredModes := map[string]bool{}
	for _, model := range minimaxPresetModels() {
		for _, mode := range model.Modes {
			coveredModes[mode.ID] = true
			if strings.TrimSpace(catalogLabels[mode.ID]) == "" {
				return fmt.Errorf("catalog label for mode %q is required", mode.ID)
			}
		}
	}
	for modeID, label := range catalogLabels {
		if !coveredModes[modeID] {
			return fmt.Errorf("catalog label %q does not match a preset mode", modeID)
		}
		if strings.TrimSpace(label) == "" {
			return fmt.Errorf("catalog label for mode %q is empty", modeID)
		}
	}
	if strings.TrimSpace(preset.InputModes.DefaultLibraryText) == "" {
		return fmt.Errorf("default library input mode label is required")
	}
	if _, exists := preset.InputModes.LibraryLabels["script"]; exists {
		return fmt.Errorf("library labels must not define script")
	}
	for modeID, label := range preset.InputModes.LibraryLabels {
		if strings.TrimSpace(modeID) == "" || strings.TrimSpace(label) == "" {
			return fmt.Errorf("library input mode labels require non-empty keys and values")
		}
	}
	return nil
}

func catalogInputModeLabel(modeID string) string {
	return presetCatalogValue.Preset.InputModes.CatalogLabels[modeID]
}
