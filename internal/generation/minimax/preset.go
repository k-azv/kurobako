package minimax

import (
	"context"
	"net/http"

	"github.com/k-azv/kurobako/internal/generation"
)

type accountProber struct{}

func (accountProber) ProbeSpec() generation.ProbeSpec {
	return generation.ProbeSpec{ProbeKey: "minimax:account", Label: "MiniMax"}
}

func (accountProber) Ping(ctx context.Context, conn generation.Connection) generation.ProbeResult {
	base := v1Base(conn.BaseURL)
	if base == "" {
		return generation.ProbeResult{Status: generation.ProbeStatusFailed, Error: localTaskError("minimax_base_url_missing", nil)}
	}
	var parsed struct{}
	if err := doJSONRequest(ctx, conn, stageProbe, http.MethodPost, base+"/get_voice", map[string]string{"voice_type": "system"}, maxResponseBytes, &parsed, requestOptions{}); err != nil {
		return generation.ProbeResult{Status: generation.ProbeStatusFailed, Error: err}
	}
	return generation.ProbeResult{Status: generation.ProbeStatusPassed}
}

func presetDefinition(opts Options) generation.Preset {
	models := builtinMediaModels()
	builtins := make([]generation.PresetBuiltinModel, 0, len(models)+len(minimaxTextModelIDs))
	for _, model := range models {
		builtins = append(builtins, generation.PresetBuiltinModel{
			ModelID: model.ModelID, DisplayName: model.DisplayName, NodeKind: model.NodeKind,
			Binding: generation.ModelBinding(vendorID, model.ModelID).String(),
		})
	}
	for _, modelID := range minimaxTextModelIDs {
		builtins = append(builtins, generation.PresetBuiltinModel{
			ModelID: modelID, DisplayName: modelID, NodeKind: generation.NodeKindText,
			Binding: generation.BindingLLMOpenAIChat,
		})
	}
	return generation.Preset{
		ID: presetID, Name: vendorName, DefaultSiteID: "cn",
		Sites: []generation.PresetSite{
			{ID: "cn", BaseURL: "https://api.minimaxi.com"},
			{ID: "intl", BaseURL: "https://api.minimax.io"},
		},
		SupportedNodeKinds: []string{generation.NodeKindVideo, generation.NodeKindImage, generation.NodeKindAudio, generation.NodeKindText},
		BuiltinModels:      builtins,
		Prober:             accountProber{},
		Discoverer:         nil,
		FileUploader:       NewFileUploader(opts.DataDir, opts.Now),
	}
}
