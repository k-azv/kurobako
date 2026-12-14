package generation

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"strings"
	"time"

	"github.com/k-azv/kurobako/internal/platform"
)

const maxResponseBytes = 4 << 20

type PingResult struct {
	OK                 bool   `json:"ok"`
	DiscoverySupported bool   `json:"discovery_supported"`
	Message            string `json:"message"`
}

type miniMaxBaseResp struct {
	StatusCode int    `json:"status_code"`
	StatusMsg  string `json:"status_msg"`
}

func (service *Service) PingProvider(ctx context.Context, id string) (PingResult, error) {
	if err := service.ready(); err != nil {
		return PingResult{}, err
	}
	provider, ok := service.providerCopy(id)
	if !ok {
		return PingResult{}, fmt.Errorf("%w: %s", ErrProviderNotFound, id)
	}
	return service.ping(ctx, provider)
}

func (service *Service) PingProviderInput(ctx context.Context, input PingProviderInput) (PingResult, error) {
	if err := service.ready(); err != nil {
		return PingResult{}, err
	}
	provider := Provider{
		Track:    input.Track,
		PresetID: input.PresetID,
		SiteID:   input.SiteID,
		Protocol: input.Protocol,
		BaseURL:  input.BaseURL,
		APIKey:   input.APIKey,
	}
	if input.ReuseStoredAPIKey {
		if input.ProviderID != "" {
			stored, ok := service.providerCopy(input.ProviderID)
			if !ok {
				return PingResult{}, fmt.Errorf("%w: %s", ErrProviderNotFound, input.ProviderID)
			}
			provider.Name = stored.Name
			if provider.APIKey == "" {
				provider.APIKey = stored.APIKey
			}
		} else if provider.APIKey == "" {
			return PingResult{}, platform.WrapAppError("provider_reuse_key_requires_saved", nil, ErrInvalidProviderConfig)
		}
	}
	name := provider.Name
	if name == "" {
		name = "ping"
	}
	if err := service.applyProviderFields(&provider, name, provider.Track, provider.PresetID, provider.SiteID, provider.Protocol, provider.BaseURL, provider.APIKey, nil); err != nil {
		return PingResult{}, err
	}
	return service.ping(ctx, provider)
}

func (service *Service) ping(ctx context.Context, provider Provider) (PingResult, error) {
	if provider.Track == TrackMedia {
		return service.pingVoice(ctx, provider)
	}
	if provider.Track != TrackText {
		return PingResult{}, platform.WrapAppError("provider_invalid_track", nil, ErrInvalidProviderConfig)
	}
	target, err := protocolModelsURL(provider)
	if err != nil {
		return PingResult{}, err
	}
	status, _, err := service.requestJSON(ctx, http.MethodGet, target, authHeaders(provider), nil)
	if err != nil {
		return PingResult{}, err
	}
	switch {
	case status == http.StatusNotFound || status == http.StatusMethodNotAllowed || status == http.StatusNotImplemented:
		return PingResult{
			OK:                 true,
			DiscoverySupported: false,
			Message:            "服务可达，但该协议端点不支持模型列表发现，请手动填写模型标识",
		}, nil
	case status < 200 || status >= 300:
		return PingResult{}, remoteStatusError("ping", status)
	}
	return PingResult{OK: true, DiscoverySupported: true, Message: "连通性测试成功"}, nil
}

func (service *Service) pingVoice(ctx context.Context, provider Provider) (PingResult, error) {
	base := versionedBase(effectiveBaseURL(provider), "v1")
	if base == "" {
		return PingResult{}, platform.WrapAppError("provider_endpoint_missing", nil, ErrInvalidProviderConfig)
	}
	body, err := json.Marshal(map[string]string{"voice_type": "system"})
	if err != nil {
		return PingResult{}, err
	}
	status, response, err := service.requestJSON(ctx, http.MethodPost, base+"/get_voice", authHeaders(provider), body)
	if err != nil {
		return PingResult{}, err
	}
	if status < 200 || status >= 300 {
		return PingResult{}, remoteStatusError("ping", status)
	}
	if err := checkMiniMaxBusinessResponse(response); err != nil {
		return PingResult{}, err
	}
	return PingResult{OK: true, Message: "连通性测试成功"}, nil
}

func checkMiniMaxBusinessResponse(response []byte) error {
	if len(bytes.TrimSpace(response)) == 0 {
		return nil
	}
	decoded := struct {
		BaseResp *miniMaxBaseResp `json:"base_resp"`
	}{}
	if err := json.Unmarshal(response, &decoded); err != nil {
		return remoteFormatError()
	}
	return miniMaxBusinessError(decoded.BaseResp)
}

func miniMaxBusinessError(baseResp *miniMaxBaseResp) error {
	if baseResp == nil || baseResp.StatusCode == 0 {
		return nil
	}
	return platform.NewAppError(miniMaxBusinessErrorCode(baseResp.StatusCode), nil)
}

func miniMaxBusinessErrorCode(code int) string {
	switch code {
	case 1004, 2049:
		return "remote_auth_failed"
	case 1008, 2053, 2067:
		return "remote_insufficient_balance"
	case 1002, 1039, 1041, 1045, 2045, 2046, 2047, 2056, 2062:
		return "remote_rate_limited"
	case 2022, 2061, 2068, 2069:
		return "remote_permission_denied"
	default:
		return "remote_business_error"
	}
}

func (service *Service) DiscoverProviderModels(ctx context.Context, id string) (DiscoverModelsResult, error) {
	if err := service.ready(); err != nil {
		return DiscoverModelsResult{}, err
	}
	provider, ok := service.providerCopy(id)
	if !ok {
		return DiscoverModelsResult{}, fmt.Errorf("%w: %s", ErrProviderNotFound, id)
	}
	if provider.Track != TrackText {
		return DiscoverModelsResult{
			Models:           providerModelIDs(provider),
			DiscoveredModels: append([]string{}, provider.DiscoveredModels...),
			Supported:        false,
			Notice:           "媒体官方预设不支持模型发现，使用固定官方模型",
		}, nil
	}
	fingerprint := providerFingerprint(provider)
	target, err := protocolModelsURL(provider)
	if err != nil {
		return DiscoverModelsResult{}, err
	}
	status, response, err := service.requestJSON(ctx, http.MethodGet, target, authHeaders(provider), nil)
	if err != nil {
		return DiscoverModelsResult{}, err
	}
	switch {
	case status == http.StatusNotFound || status == http.StatusMethodNotAllowed || status == http.StatusNotImplemented:
		return unsupportedDiscovery(provider, "该协议端点不支持模型列表，可直接手动填写模型标识"), nil
	case status < 200 || status >= 300:
		return DiscoverModelsResult{}, remoteStatusError("discover_models", status)
	}
	discovered, err := parseDiscoveredModels(provider.Protocol, response)
	if err != nil {
		return DiscoverModelsResult{}, err
	}
	if len(discovered) == 0 {
		return unsupportedDiscovery(provider, "该协议未返回模型列表，可直接手动填写模型标识"), nil
	}
	if err := ctx.Err(); err != nil {
		return DiscoverModelsResult{}, err
	}
	var result DiscoverModelsResult
	err = service.withWrite(ctx, func(ctx context.Context) error {
		service.mu.Lock()
		defer service.mu.Unlock()
		current := service.findLocked(id)
		if current == nil {
			return fmt.Errorf("%w: %s", ErrProviderNotFound, id)
		}
		if providerFingerprint(*current) != fingerprint {
			return ErrProviderChanged
		}
		updated := *current
		updated.ManualModels = append([]string{}, current.ManualModels...)
		updated.DiscoveredModels = append([]string{}, discovered...)
		updated.UpdatedAt = time.Now().UnixMilli()
		next := make([]*Provider, 0, len(service.providers))
		for _, candidate := range service.providers {
			if candidate.ID == id {
				copy := updated
				next = append(next, &copy)
				continue
			}
			next = append(next, candidate)
		}
		if err := service.persistProvidersLocked(next); err != nil {
			return err
		}
		service.providers = next
		result = DiscoverModelsResult{
			Models:           providerModelIDs(updated),
			DiscoveredModels: append([]string{}, updated.DiscoveredModels...),
			Supported:        true,
		}
		return nil
	})
	if err != nil {
		return DiscoverModelsResult{}, err
	}
	service.publishProvider(id, "updated")
	return result, nil
}

func unsupportedDiscovery(provider Provider, notice string) DiscoverModelsResult {
	return DiscoverModelsResult{
		Models:           providerModelIDs(provider),
		DiscoveredModels: append([]string{}, provider.DiscoveredModels...),
		Supported:        false,
		Notice:           notice,
	}
}

func parseDiscoveredModels(protocol string, response []byte) ([]string, error) {
	ids := []string{}
	switch protocol {
	case ProtocolGoogleGemini:
		decoded := struct {
			Models []struct {
				Name string `json:"name"`
			} `json:"models"`
		}{}
		if err := json.Unmarshal(response, &decoded); err != nil {
			return nil, remoteFormatError()
		}
		for _, model := range decoded.Models {
			ids = append(ids, strings.TrimPrefix(strings.TrimSpace(model.Name), "models/"))
		}
	default:
		decoded := struct {
			Data []struct {
				ID string `json:"id"`
			} `json:"data"`
		}{}
		if err := json.Unmarshal(response, &decoded); err != nil {
			return nil, remoteFormatError()
		}
		for _, model := range decoded.Data {
			ids = append(ids, model.ID)
		}
	}
	return uniqueStrings(ids), nil
}

func protocolModelsURL(provider Provider) (string, error) {
	base := protocolBase(provider)
	if base == "" {
		return "", platform.WrapAppError("provider_endpoint_missing", nil, ErrInvalidProviderConfig)
	}
	switch provider.Protocol {
	case ProtocolOpenAIChat, ProtocolOpenAIResponses:
		return base + "/models", nil
	case ProtocolAnthropicMessages:
		if strings.HasSuffix(strings.TrimRight(base, "/"), "/v1") {
			return base + "/models", nil
		}
		return base + "/v1/models", nil
	case ProtocolGoogleGemini:
		return versionedBase(base, "v1beta") + "/models", nil
	default:
		return "", platform.WrapAppError("provider_invalid_protocol", nil, ErrInvalidProviderConfig)
	}
}

func authHeaders(provider Provider) map[string]string {
	return protocolAuthHeaders(provider.Protocol, provider.APIKey)
}

func protocolAuthHeaders(protocol, apiKey string) map[string]string {
	headers := map[string]string{}
	switch protocol {
	case ProtocolAnthropicMessages:
		if apiKey != "" {
			headers["x-api-key"] = apiKey
		}
		headers["anthropic-version"] = "2023-06-01"
	case ProtocolGoogleGemini:
		if apiKey != "" {
			headers["x-goog-api-key"] = apiKey
		}
	default:
		if apiKey != "" {
			headers["Authorization"] = "Bearer " + apiKey
		}
	}
	return headers
}

func (service *Service) requestJSON(ctx context.Context, method, target string, headers map[string]string, body []byte) (int, []byte, error) {
	var reader io.Reader
	if body != nil {
		reader = bytes.NewReader(body)
	}
	request, err := http.NewRequestWithContext(ctx, method, target, reader)
	if err != nil {
		return 0, nil, platform.NewAppError("remote_invalid_url", nil)
	}
	request.Header.Set("Accept", "application/json")
	request.Header.Set("User-Agent", "Kurobako/0.1")
	if body != nil {
		request.Header.Set("Content-Type", "application/json")
	}
	for key, value := range headers {
		request.Header.Set(key, value)
	}
	response, err := service.httpClient.Do(request)
	if err != nil {
		return 0, nil, classifyTransportError(err)
	}
	defer response.Body.Close()
	responseBody, err := io.ReadAll(io.LimitReader(response.Body, maxResponseBytes))
	if err != nil {
		return 0, nil, classifyTransportError(err)
	}
	return response.StatusCode, responseBody, nil
}

func classifyTransportError(err error) error {
	switch {
	case errors.Is(err, platform.ErrLoopbackOnly):
		return platform.WrapAppError("remote_loopback_only", nil, err)
	case errors.Is(err, context.DeadlineExceeded):
		return platform.WrapAppError("remote_timeout", nil, err)
	case errors.Is(err, context.Canceled):
		return platform.WrapAppError("remote_canceled", nil, err)
	default:
		return platform.NewAppError("remote_connection_failed", nil)
	}
}

func remoteStatusError(action string, status int) error {
	switch {
	case status == http.StatusUnauthorized:
		return platform.NewAppError("remote_auth_failed", nil)
	case status == http.StatusPaymentRequired:
		return platform.NewAppError("remote_insufficient_balance", nil)
	case status == http.StatusForbidden:
		return platform.NewAppError("remote_permission_denied", nil)
	case status == http.StatusTooManyRequests:
		return platform.NewAppError("remote_rate_limited", nil)
	case status >= 500:
		return platform.NewAppError("remote_service_unavailable", nil)
	default:
		return platform.NewAppError("remote_request_failed", map[string]string{"action": action})
	}
}

func remoteFormatError() error {
	return platform.NewAppError("remote_invalid_response", nil)
}

func errorSnippet(body []byte) string {
	text := strings.TrimSpace(string(body))
	if len(text) > 300 {
		text = text[:300]
	}
	return text
}
