package generation

import "testing"

func mustOK(t *testing.T, err error) {
	t.Helper()
	if err != nil {
		t.Fatal(err)
	}
}

func registerInternalTestRegistry(t *testing.T, service *Service) {
	t.Helper()
	mustOK(t, service.Registry().RegisterPreset(Preset{
		ID: "minimax", Name: "MiniMax", DefaultSiteID: "cn",
		Sites: []PresetSite{
			{ID: "cn", BaseURL: "https://api.minimaxi.com"},
			{ID: "intl", BaseURL: "https://api.minimax.io"},
		},
		SupportedNodeKinds: []string{},
	}))
	mustOK(t, service.Registry().Freeze())
}
