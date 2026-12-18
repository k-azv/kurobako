package llm

import (
	"fmt"
	"net/http"
	"net/url"
	"strings"
	"time"

	"github.com/k-azv/kurobako/internal/generation"
)

type Options struct {
	DataDir               string
	HTTPClient            *http.Client
	ModelsDevURL          string
	ReadIdleTimeout       time.Duration
	ResponseHeaderTimeout time.Duration
	Now                   func() time.Time
}

const defaultModelsDevURL = "https://models.dev/api.json"

// Register 向全局注册表一次性注册四套标准 LLM 流式协议与 models.dev 文本元数据装饰器
func Register(reg *generation.Registry, opts Options) (*ModelsDevCatalog, error) {
	if reg == nil {
		return nil, fmt.Errorf("llm: registry is required")
	}
	config := streamConfig{
		readIdleTimeout:       opts.ReadIdleTimeout,
		responseHeaderTimeout: opts.ResponseHeaderTimeout,
	}.withDefaults()
	catalog := newModelsDevCatalog(opts)
	if err := reg.RegisterLLMProtocol(newOpenAIChatProtocol(config)); err != nil {
		return nil, err
	}
	if err := reg.RegisterLLMProtocol(newOpenAIResponsesProtocol(config)); err != nil {
		return nil, err
	}
	if err := reg.RegisterLLMProtocol(newAnthropicMessagesProtocol(config)); err != nil {
		return nil, err
	}
	if err := reg.RegisterLLMProtocol(newGoogleGeminiProtocol(config)); err != nil {
		return nil, err
	}
	if err := reg.RegisterTextMetadataLookup(catalog); err != nil {
		return nil, err
	}
	return catalog, nil
}

// openAIEndpointBase 仅在路径为空或根路径时补齐 /v1，保留用户显式路径前缀
func openAIEndpointBase(baseURL string) string {
	trimmed := strings.TrimRight(strings.TrimSpace(baseURL), "/")
	if trimmed == "" {
		return ""
	}
	parsed, err := url.Parse(trimmed)
	if err != nil {
		return trimmed
	}
	if strings.TrimSpace(parsed.Path) == "" || parsed.Path == "/" {
		return trimmed + "/v1"
	}
	return trimmed
}

func anthropicEndpointBase(baseURL string) string {
	base := strings.TrimRight(strings.TrimSpace(baseURL), "/")
	if base == "" {
		return ""
	}
	if strings.HasSuffix(base, "/v1") {
		return base
	}
	return base + "/v1"
}

func geminiEndpointBase(baseURL string) string {
	base := strings.TrimRight(strings.TrimSpace(baseURL), "/")
	if base == "" {
		return ""
	}
	if parsed, err := url.Parse(base); err == nil && hasExplicitAPIVersionPath(parsed.Path) {
		return base
	}
	return base + "/v1beta"
}

func hasExplicitAPIVersionPath(rawPath string) bool {
	trimmed := strings.TrimRight(rawPath, "/")
	if trimmed == "" {
		return false
	}
	index := strings.LastIndexByte(trimmed, '/')
	segment := trimmed[index+1:]
	if len(segment) < 2 || segment[0] != 'v' {
		return false
	}
	rest := segment[1:]
	digits := 0
	for digits < len(rest) && rest[digits] >= '0' && rest[digits] <= '9' {
		digits++
	}
	if digits == 0 {
		return false
	}
	rest = rest[digits:]
	if rest == "" {
		return true
	}
	for _, channel := range []string{"alpha", "beta"} {
		if strings.HasPrefix(rest, channel) {
			rest = rest[len(channel):]
			for len(rest) > 0 && rest[0] >= '0' && rest[0] <= '9' {
				rest = rest[1:]
			}
			return rest == ""
		}
	}
	return false
}
