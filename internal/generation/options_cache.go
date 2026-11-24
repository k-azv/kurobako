package generation

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io/fs"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"time"
)

const voiceParameterKey = "voice_id"

// DynamicOptionsResult is one dynamic option list with cache provenance.
type DynamicOptionsResult struct {
	Options      []ParameterOption `json:"options"`
	FromCache    bool              `json:"from_cache"`
	CachedAt     int64             `json:"cached_at"`
	RefreshError string            `json:"refresh_error,omitempty"`
}

type optionCacheEntry struct {
	ConfigFingerprint string            `json:"config_fingerprint"`
	Options           []ParameterOption `json:"options"`
	UpdatedAt         int64             `json:"updated_at"`
}

type optionsFile struct {
	Providers map[string]map[string]optionCacheEntry `json:"providers"`
}

type voiceCatalog struct {
	BaseResp        *miniMaxBaseResp `json:"base_resp"`
	SystemVoice     []voiceEntry     `json:"system_voice"`
	VoiceCloning    []voiceEntry     `json:"voice_cloning"`
	VoiceGeneration []voiceEntry     `json:"voice_generation"`
}

type voiceEntry struct {
	VoiceID   string `json:"voice_id"`
	VoiceName string `json:"voice_name"`
}

// ListOptions returns dynamic options for one provider parameter. For
// voice_id it uses the local cache, refreshes from the MiniMax get_voice
// endpoint, and falls back to built-in voices when no cache exists.
func (service *Service) ListOptions(ctx context.Context, providerID, paramKey string, refresh bool) (DynamicOptionsResult, error) {
	if err := service.ready(); err != nil {
		return DynamicOptionsResult{}, err
	}
	if service.optionsErr != nil {
		return DynamicOptionsResult{}, fmt.Errorf("generation: load provider options: %w", service.optionsErr)
	}
	provider, ok := service.providerCopy(providerID)
	if !ok {
		return DynamicOptionsResult{}, fmt.Errorf("%w: %s", ErrProviderNotFound, providerID)
	}
	if paramKey != voiceParameterKey {
		return DynamicOptionsResult{}, fmt.Errorf("%w: %s", ErrUnsupportedOptions, paramKey)
	}
	if provider.PresetID != PresetMiniMax {
		return DynamicOptionsResult{}, fmt.Errorf("%w: %s", ErrUnsupportedOptions, paramKey)
	}
	fingerprint := providerFingerprint(provider)
	if !refresh {
		if cached, found := service.cachedOptions(providerID, paramKey, fingerprint); found {
			return DynamicOptionsResult{Options: cached.Options, FromCache: true, CachedAt: cached.UpdatedAt}, nil
		}
		return DynamicOptionsResult{Options: builtinVoiceOptions(), FromCache: false}, nil
	}
	options, err := service.fetchVoiceOptions(ctx, provider)
	if err != nil {
		if cached, found := service.cachedOptions(providerID, paramKey, fingerprint); found {
			return DynamicOptionsResult{
				Options:      cached.Options,
				FromCache:    true,
				CachedAt:     cached.UpdatedAt,
				RefreshError: err.Error(),
			}, nil
		}
		return DynamicOptionsResult{}, err
	}
	if err := ctx.Err(); err != nil {
		return DynamicOptionsResult{}, err
	}
	updatedAt := time.Now().UnixMilli()
	var writeErr error
	writeErr = service.withWrite(ctx, func(ctx context.Context) error {
		service.mu.Lock()
		defer service.mu.Unlock()
		current := service.findLocked(providerID)
		if current == nil {
			return fmt.Errorf("%w: %s", ErrProviderNotFound, providerID)
		}
		if providerFingerprint(*current) != fingerprint {
			return ErrProviderChanged
		}
		next := cloneOptions(service.options)
		if next[providerID] == nil {
			next[providerID] = map[string]optionCacheEntry{}
		}
		next[providerID][paramKey] = optionCacheEntry{
			ConfigFingerprint: fingerprint,
			Options:           options,
			UpdatedAt:         updatedAt,
		}
		if err := persistOptions(service.dataDir, next); err != nil {
			return err
		}
		service.options = next
		return nil
	})
	if writeErr != nil {
		return DynamicOptionsResult{}, writeErr
	}
	return DynamicOptionsResult{Options: options, FromCache: false, CachedAt: updatedAt}, nil
}

func (service *Service) cachedOptions(providerID, paramKey, fingerprint string) (optionCacheEntry, bool) {
	service.mu.RLock()
	defer service.mu.RUnlock()
	byParameter, ok := service.options[providerID]
	if !ok {
		return optionCacheEntry{}, false
	}
	entry, ok := byParameter[paramKey]
	if !ok || entry.ConfigFingerprint != fingerprint || len(entry.Options) == 0 {
		return optionCacheEntry{}, false
	}
	entry.Options = append([]ParameterOption(nil), entry.Options...)
	return entry, true
}

func (service *Service) fetchVoiceOptions(ctx context.Context, provider Provider) ([]ParameterOption, error) {
	base := versionedBase(effectiveBaseURL(provider), "v1")
	if base == "" {
		return nil, fmt.Errorf("%w: 未配置服务站点或 Base URL", ErrInvalidProviderConfig)
	}
	body, err := json.Marshal(map[string]string{"voice_type": "all"})
	if err != nil {
		return nil, err
	}
	status, response, err := service.requestJSON(ctx, http.MethodPost, base+"/get_voice", authHeaders(provider), body)
	if err != nil {
		return nil, err
	}
	if status < 200 || status >= 300 {
		return nil, fmt.Errorf("generation: 音色列表请求失败: HTTP %d: %s", status, errorSnippet(response))
	}
	decoded := voiceCatalog{}
	if err := json.Unmarshal(response, &decoded); err != nil {
		return nil, fmt.Errorf("generation: 音色列表响应无效: %w", err)
	}
	if err := miniMaxBusinessError(decoded.BaseResp); err != nil {
		return nil, err
	}
	options := []ParameterOption{}
	seen := map[string]bool{}
	for _, group := range [][]voiceEntry{decoded.SystemVoice, decoded.VoiceCloning, decoded.VoiceGeneration} {
		for _, voice := range group {
			value := strings.TrimSpace(voice.VoiceID)
			if value == "" || seen[value] {
				continue
			}
			seen[value] = true
			label := strings.TrimSpace(voice.VoiceName)
			if label == "" {
				label = value
			}
			options = append(options, ParameterOption{Value: value, Label: label})
		}
	}
	if len(options) == 0 {
		return nil, fmt.Errorf("generation: 音色列表为空")
	}
	return options, nil
}

func builtinVoiceOptions() []ParameterOption {
	values := []ParameterOption{
		{Value: "male-qn-qingse", Label: "青涩青年音色"},
		{Value: "female-shaonv", Label: "少女音色"},
		{Value: "female-yujie", Label: "御姐音色"},
		{Value: "male-qn-jingying", Label: "精英青年音色"},
		{Value: "presenter_male", Label: "男性主持人"},
		{Value: "presenter_female", Label: "女性主持人"},
		{Value: "audiobook_male_1", Label: "有声书男声 1"},
		{Value: "audiobook_female_1", Label: "有声书女声 1"},
	}
	return append([]ParameterOption(nil), values...)
}

func cloneOptions(options map[string]map[string]optionCacheEntry) map[string]map[string]optionCacheEntry {
	next := make(map[string]map[string]optionCacheEntry, len(options))
	for providerID, byParameter := range options {
		parameters := make(map[string]optionCacheEntry, len(byParameter))
		for paramKey, entry := range byParameter {
			entry.Options = append([]ParameterOption(nil), entry.Options...)
			parameters[paramKey] = entry
		}
		next[providerID] = parameters
	}
	return next
}

func withoutProviderOptions(options map[string]map[string]optionCacheEntry, providerID string) map[string]map[string]optionCacheEntry {
	next := cloneOptions(options)
	delete(next, providerID)
	return next
}

func (service *Service) loadOptions() error {
	if service.dataDir == "" {
		return nil
	}
	path := filepath.Join(service.dataDir, "provider_options.json")
	raw, err := os.ReadFile(path)
	if err != nil {
		if errors.Is(err, fs.ErrNotExist) {
			return nil
		}
		return err
	}
	decoded := optionsFile{}
	if err := json.Unmarshal(raw, &decoded); err != nil {
		return fmt.Errorf("decode %s: %w", path, err)
	}
	if decoded.Providers == nil {
		decoded.Providers = map[string]map[string]optionCacheEntry{}
	}
	service.options = decoded.Providers
	return nil
}

func persistOptions(dataDir string, options map[string]map[string]optionCacheEntry) error {
	if dataDir == "" {
		return nil
	}
	payload := optionsFile{Providers: options}
	if payload.Providers == nil {
		payload.Providers = map[string]map[string]optionCacheEntry{}
	}
	encoded, err := json.Marshal(payload)
	if err != nil {
		return err
	}
	if err := writeFileAtomic(dataDir, "provider_options.json", encoded); err != nil {
		return fmt.Errorf("persist provider options: %w", err)
	}
	return nil
}
