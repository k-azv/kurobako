package minimax

import (
	"bytes"
	"context"
	"encoding/json"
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
	var parsed struct {
		BaseResp    *miniMaxBaseResp `json:"base_resp"`
		SystemVoice json.RawMessage  `json:"system_voice"`
	}
	if err := doJSONRequest(ctx, conn, stageProbe, http.MethodPost, base+"/get_voice", map[string]string{"voice_type": "system"}, maxResponseBytes, &parsed, requestOptions{}); err != nil {
		return generation.ProbeResult{Status: generation.ProbeStatusFailed, Error: err}
	}
	if !validProbeResponse(parsed.BaseResp, parsed.SystemVoice) {
		return generation.ProbeResult{
			Status: generation.ProbeStatusFailed,
			Error:  &generation.TaskError{Code: "invalid_response", Retryable: false},
		}
	}
	return generation.ProbeResult{Status: generation.ProbeStatusPassed}
}

func validProbeResponse(baseResp *miniMaxBaseResp, systemVoice json.RawMessage) bool {
	if baseResp != nil {
		return baseResp.StatusCode == 0
	}
	trimmed := bytes.TrimSpace(systemVoice)
	if len(trimmed) == 0 || trimmed[0] != '[' {
		return false
	}
	var voices []json.RawMessage
	return json.Unmarshal(trimmed, &voices) == nil
}

func presetDefinition(opts Options) generation.Preset {
	models := builtinMediaModels()
	builtins := make([]generation.PresetBuiltinModel, 0, len(models)+len(minimaxTextModelIDs))
	for _, model := range models {
		builtins = append(builtins, generation.PresetBuiltinModel{
			ModelID: model.ModelID, DisplayName: model.DisplayName, NodeKind: model.NodeKind,
			Binding: generation.ModelBinding(namespaceID, model.ModelID).String(),
		})
	}
	for _, modelID := range minimaxTextModelIDs {
		builtins = append(builtins, generation.PresetBuiltinModel{
			ModelID: modelID, DisplayName: modelID, NodeKind: generation.NodeKindText,
			Binding: generation.BindingLLMOpenAIChat,
		})
	}
	return generation.Preset{
		ID: presetID, Name: namespaceName, DefaultSiteID: "cn",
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
