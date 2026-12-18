package minimax_test

import (
	"bytes"
	"context"
	"encoding/json"
	"io"
	"iter"
	"net/http"
	"net/http/httptest"
	"strconv"
	"sync"
	"testing"
	"time"

	"github.com/k-azv/kurobako/internal/generation"
	"github.com/k-azv/kurobako/internal/generation/provider/minimax"
	"github.com/k-azv/kurobako/internal/platform"
)

type stubLLMProtocol struct {
	spec generation.LLMProtocolSpec
}

func (protocol stubLLMProtocol) Spec() generation.LLMProtocolSpec {
	return protocol.spec
}

func (protocol stubLLMProtocol) Stream(context.Context, generation.Connection, generation.LLMRequest) iter.Seq2[generation.StreamEvent, error] {
	return func(func(generation.StreamEvent, error) bool) {}
}

func newStubLLMProtocol() generation.LLMProtocol {
	return stubLLMProtocol{spec: generation.LLMProtocolSpec{
		ProtocolID: generation.ProtocolOpenAIChat, DisplayName: "OpenAI Chat",
	}}
}

func newMiniMaxRegistry(t *testing.T, dataDir string, now func() time.Time) *generation.Registry {
	t.Helper()
	reg := generation.NewRegistry()
	if err := reg.RegisterLLMProtocol(newStubLLMProtocol()); err != nil {
		t.Fatalf("register stub llm: %v", err)
	}
	if err := minimax.Register(reg, minimax.Options{DataDir: dataDir, Now: now}); err != nil {
		t.Fatalf("register minimax: %v", err)
	}
	if err := reg.Freeze(); err != nil {
		t.Fatalf("freeze registry: %v", err)
	}
	return reg
}

func resolveMedia(t *testing.T, reg *generation.Registry, binding string) generation.ResolvedMediaBinding {
	t.Helper()
	resolved, err := reg.ResolveMedia(binding)
	if err != nil {
		t.Fatalf("resolve media %s: %v", binding, err)
	}
	return resolved
}

func testConnection(baseURL, apiKey string) generation.Connection {
	return generation.Connection{
		ProviderID: "provider-test", BaseURL: baseURL, APIKey: apiKey,
		Client: platform.NewLoopbackHTTPClient(5 * time.Second),
	}
}

func findModeSpec(t *testing.T, caps generation.Capabilities, modeID string) generation.ModeSpec {
	t.Helper()
	for _, mode := range caps.Modes {
		if mode.ID == modeID {
			return mode
		}
	}
	t.Fatalf("mode %q not declared", modeID)
	return generation.ModeSpec{}
}

func findParamSpec(t *testing.T, caps generation.Capabilities, key string) generation.ParamSpec {
	t.Helper()
	for _, param := range caps.Parameters {
		if param.Key == key {
			return param
		}
	}
	t.Fatalf("parameter %q not declared", key)
	return generation.ParamSpec{}
}

func hasParamSpec(caps generation.Capabilities, key string) bool {
	for _, param := range caps.Parameters {
		if param.Key == key {
			return true
		}
	}
	return false
}

func paramOptionValues(options []generation.ParamOption) []string {
	values := make([]string, 0, len(options))
	for _, option := range options {
		values = append(values, option.Value)
	}
	return values
}

type recordedRequest struct {
	Method string
	Path   string
	URI    string
	Header http.Header
	Body   []byte
}

type requestLog struct {
	mu       sync.Mutex
	requests []recordedRequest
}

func (log *requestLog) snapshot() []recordedRequest {
	log.mu.Lock()
	defer log.mu.Unlock()
	return append([]recordedRequest(nil), log.requests...)
}

func (log *requestLog) count() int {
	log.mu.Lock()
	defer log.mu.Unlock()
	return len(log.requests)
}

func newRecordingServer(t *testing.T, handler func(writer http.ResponseWriter, request *http.Request, body []byte)) (*httptest.Server, *requestLog) {
	t.Helper()
	log := &requestLog{}
	server := httptest.NewServer(http.HandlerFunc(func(writer http.ResponseWriter, request *http.Request) {
		body, _ := io.ReadAll(request.Body)
		log.mu.Lock()
		log.requests = append(log.requests, recordedRequest{
			Method: request.Method, Path: request.URL.Path, URI: request.URL.RequestURI(),
			Header: request.Header.Clone(), Body: body,
		})
		log.mu.Unlock()
		request.Body = io.NopCloser(bytes.NewReader(body))
		if handler != nil {
			handler(writer, request, body)
			return
		}
		writer.WriteHeader(http.StatusNoContent)
	}))
	t.Cleanup(server.Close)
	return server, log
}

func writeJSON(writer http.ResponseWriter, body string) {
	writer.Header().Set("Content-Type", "application/json")
	writer.WriteHeader(http.StatusOK)
	_, _ = io.WriteString(writer, body)
}

func decodeJSONMap(t *testing.T, raw []byte) map[string]any {
	t.Helper()
	decoder := json.NewDecoder(bytes.NewReader(raw))
	decoder.UseNumber()
	var decoded map[string]any
	if err := decoder.Decode(&decoded); err != nil {
		t.Fatalf("decode json: %v body=%s", err, raw)
	}
	return decoded
}

func nestedObject(t *testing.T, root map[string]any, key string) map[string]any {
	t.Helper()
	value, ok := root[key]
	if !ok {
		t.Fatalf("missing key %q in %#v", key, root)
	}
	object, ok := value.(map[string]any)
	if !ok {
		t.Fatalf("key %q is not object: %#v", key, value)
	}
	return object
}

func nestedSlice(t *testing.T, root map[string]any, key string) []any {
	t.Helper()
	value, ok := root[key]
	if !ok {
		t.Fatalf("missing key %q in %#v", key, root)
	}
	slice, ok := value.([]any)
	if !ok {
		t.Fatalf("key %q is not array: %#v", key, value)
	}
	return slice
}

func jsonKeyExists(raw []byte, key string) bool {
	decoder := json.NewDecoder(bytes.NewReader(raw))
	decoder.UseNumber()
	var value any
	if err := decoder.Decode(&value); err != nil {
		return false
	}
	var walk func(any) bool
	walk = func(node any) bool {
		switch typed := node.(type) {
		case map[string]any:
			if _, ok := typed[key]; ok {
				return true
			}
			for _, child := range typed {
				if walk(child) {
					return true
				}
			}
		case []any:
			for _, child := range typed {
				if walk(child) {
					return true
				}
			}
		}
		return false
	}
	return walk(value)
}

func jsonNumberEquals(value any, want string) bool {
	switch typed := value.(type) {
	case json.Number:
		return typed.String() == want
	case float64:
		return strconv.FormatFloat(typed, 'f', -1, 64) == want
	case string:
		return typed == want
	default:
		return false
	}
}
