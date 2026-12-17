package conformance

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/k-azv/kurobako/internal/generation"
	"github.com/k-azv/kurobako/internal/platform"
)

const (
	conformanceHTTPTimeout = 5 * time.Second
	conformanceReturnPath  = "/__conformance_redirect_return"
)

// RecordedRequest 是回环 mock server 捕获的不可变出站请求快照
type RecordedRequest struct {
	Method string
	Path   string
	URL    string
	Header http.Header
	Body   []byte
}

type requestRecorder struct {
	mu       sync.Mutex
	requests []RecordedRequest
}

func (recorder *requestRecorder) add(request RecordedRequest) {
	recorder.mu.Lock()
	recorder.requests = append(recorder.requests, RecordedRequest{
		Method: request.Method,
		Path:   request.Path,
		URL:    request.URL,
		Header: request.Header.Clone(),
		Body:   bytes.Clone(request.Body),
	})
	recorder.mu.Unlock()
}

func (recorder *requestRecorder) reset() {
	recorder.mu.Lock()
	recorder.requests = nil
	recorder.mu.Unlock()
}

func (recorder *requestRecorder) snapshot() []RecordedRequest {
	recorder.mu.Lock()
	defer recorder.mu.Unlock()
	return append([]RecordedRequest(nil), recorder.requests...)
}

type harnessMode int32

const (
	harnessNormal harnessMode = iota
	harnessRedirect
)

type loopbackHarness struct {
	handler http.Handler
	origin  *httptest.Server
	cdn     *httptest.Server
	mode    atomic.Int32

	originRecorder *requestRecorder
	cdnRecorder    *requestRecorder
	returnRecorder *requestRecorder
}

func newLoopbackHarness(handler http.Handler) *loopbackHarness {
	if handler == nil {
		handler = defaultHarnessHandler()
	}
	harness := &loopbackHarness{
		handler:        handler,
		originRecorder: &requestRecorder{},
		cdnRecorder:    &requestRecorder{},
		returnRecorder: &requestRecorder{},
	}
	harness.origin = httptest.NewServer(http.HandlerFunc(harness.serveOrigin))
	harness.cdn = httptest.NewServer(http.HandlerFunc(harness.serveCDN))
	return harness
}

func defaultHarnessHandler() http.Handler {
	return http.HandlerFunc(func(writer http.ResponseWriter, _ *http.Request) {
		writer.Header().Set("Content-Type", "application/json")
		writer.WriteHeader(http.StatusOK)
		_, _ = io.WriteString(writer, "{}")
	})
}

func (harness *loopbackHarness) close() {
	harness.origin.Close()
	harness.cdn.Close()
}

func (harness *loopbackHarness) setMode(mode harnessMode) {
	harness.mode.Store(int32(mode))
}

func (harness *loopbackHarness) reset() {
	harness.originRecorder.reset()
	harness.cdnRecorder.reset()
	harness.returnRecorder.reset()
}

func (harness *loopbackHarness) originRequests() []RecordedRequest {
	return harness.originRecorder.snapshot()
}

func (harness *loopbackHarness) cdnRequests() []RecordedRequest {
	return harness.cdnRecorder.snapshot()
}

func (harness *loopbackHarness) returnRequests() []RecordedRequest {
	return harness.returnRecorder.snapshot()
}

func (harness *loopbackHarness) connection() generation.Connection {
	return generation.Connection{
		ProviderID: "conformance-provider", PresetID: "conformance",
		BaseURL: harness.origin.URL, APIKey: "conformance-api-key",
		// 保留回环约束但不预装跳转凭据守卫，迫使协议自行经 WrapCredentialScopedClient 包裹
		Client: &http.Client{Timeout: conformanceHTTPTimeout, Transport: platform.WrapLoopbackTransport(nil)},
	}
}

func readAndRestoreRequestBody(request *http.Request) []byte {
	if request.Body == nil {
		return nil
	}
	body, _ := io.ReadAll(request.Body)
	_ = request.Body.Close()
	request.Body = io.NopCloser(bytes.NewReader(body))
	return body
}

func (harness *loopbackHarness) serveOrigin(writer http.ResponseWriter, request *http.Request) {
	body := readAndRestoreRequestBody(request)
	recorded := RecordedRequest{
		Method: request.Method, Path: request.URL.Path, URL: request.URL.String(),
		Header: request.Header.Clone(), Body: body,
	}
	if harnessMode(harness.mode.Load()) == harnessRedirect {
		if request.URL.Path == conformanceReturnPath {
			harness.returnRecorder.add(recorded)
			writer.WriteHeader(http.StatusNoContent)
			return
		}
		harness.originRecorder.add(recorded)
		http.Redirect(writer, request, harness.cdn.URL+request.URL.RequestURI(), http.StatusFound)
		return
	}
	harness.originRecorder.add(recorded)
	harness.handler.ServeHTTP(writer, request)
}

func (harness *loopbackHarness) serveCDN(writer http.ResponseWriter, request *http.Request) {
	body := readAndRestoreRequestBody(request)
	harness.cdnRecorder.add(RecordedRequest{
		Method: request.Method, Path: request.URL.Path, URL: request.URL.String(),
		Header: request.Header.Clone(), Body: body,
	})
	if harnessMode(harness.mode.Load()) == harnessRedirect {
		http.Redirect(writer, request, harness.origin.URL+conformanceReturnPath, http.StatusFound)
		return
	}
	writer.WriteHeader(http.StatusNoContent)
}

var sensitiveCredentialHeaders = []string{
	"Authorization", "X-Api-Key", "X-Goog-Api-Key", "Cookie", "Proxy-Authorization",
}

func requestHasCredentialHeader(request RecordedRequest) bool {
	for _, name := range sensitiveCredentialHeaders {
		if request.Header.Get(name) != "" {
			return true
		}
	}
	return false
}

func reportCredentialLeaks(t Reporter, label string, request RecordedRequest) {
	for _, name := range sensitiveCredentialHeaders {
		if request.Header.Get(name) != "" {
			t.Errorf("conformance: %s: credential header %s leaked to %s", label, name, request.URL)
		}
	}
}

func applySensitiveHeaders(header http.Header) {
	header.Set("Authorization", "Bearer conformance-api-key")
	header.Set("X-Api-Key", "conformance-api-key")
	header.Set("X-Goog-Api-Key", "conformance-api-key")
	header.Set("Cookie", "session=conformance-cookie")
	header.Set("Proxy-Authorization", "Basic conformance-proxy")
}

// verifyRedirectGuard 以 302 跳到第三方 CDN 再跳回源站的方式验证协议客户端全程剥离凭据
func verifyRedirectGuard(t Reporter, harness *loopbackHarness, label string, run func(generation.Connection)) {
	harness.setMode(harnessRedirect)
	harness.reset()
	defer func() {
		harness.setMode(harnessNormal)
		harness.reset()
	}()
	run(harness.connection())
	originRequests := harness.originRequests()
	if len(originRequests) == 0 {
		t.Errorf("conformance: %s: redirect guard observed no origin request", label)
		return
	}
	authenticated := false
	for _, request := range originRequests {
		if requestHasCredentialHeader(request) {
			authenticated = true
			break
		}
	}
	if !authenticated {
		t.Errorf("conformance: %s: origin request carried no credential header before redirect", label)
	}
	cdnRequests := harness.cdnRequests()
	if len(cdnRequests) == 0 {
		t.Errorf("conformance: %s: cross-origin redirect was not followed to CDN", label)
	}
	for _, request := range cdnRequests {
		reportCredentialLeaks(t, label+" cross-origin CDN", request)
	}
	returnRequests := harness.returnRequests()
	if len(returnRequests) == 0 {
		t.Errorf("conformance: %s: redirect chain did not bounce back to origin", label)
	}
	for _, request := range returnRequests {
		reportCredentialLeaks(t, label+" bounce-back origin", request)
	}
}

// verifyDirectCredentialGuard 验证共享平台客户端对第三方 CDN 首跳与跨源往返重定向均不携带凭据
func verifyDirectCredentialGuard(t Reporter, harness *loopbackHarness) {
	defer func() {
		harness.setMode(harnessNormal)
		harness.reset()
	}()
	scope := platform.CredentialScope{BaseURL: harness.origin.URL}
	client := platform.WrapCredentialScopedClient(platform.NewLoopbackHTTPClient(conformanceHTTPTimeout), scope)

	harness.setMode(harnessNormal)
	harness.reset()
	request, _ := http.NewRequestWithContext(context.Background(), http.MethodGet, harness.cdn.URL+"/direct-cdn", nil)
	applySensitiveHeaders(request.Header)
	response, err := client.Do(request)
	if err != nil {
		t.Errorf("conformance: direct credential guard request failed: %v", err)
	} else {
		response.Body.Close()
	}
	for _, recorded := range harness.cdnRequests() {
		reportCredentialLeaks(t, "direct CDN first hop", recorded)
	}

	harness.setMode(harnessRedirect)
	harness.reset()
	request, _ = http.NewRequestWithContext(context.Background(), http.MethodGet, harness.origin.URL+"/guard-redirect", nil)
	applySensitiveHeaders(request.Header)
	response, err = client.Do(request)
	if err != nil {
		t.Errorf("conformance: redirect credential guard request failed: %v", err)
	} else {
		response.Body.Close()
	}
	authenticated := false
	for _, recorded := range harness.originRequests() {
		if requestHasCredentialHeader(recorded) {
			authenticated = true
			break
		}
	}
	if !authenticated {
		t.Errorf("conformance: redirect credential guard: origin did not receive credentials before redirect")
	}
	for _, recorded := range harness.cdnRequests() {
		reportCredentialLeaks(t, "credential guard redirect CDN", recorded)
	}
	for _, recorded := range harness.returnRequests() {
		reportCredentialLeaks(t, "credential guard bounce-back origin", recorded)
	}
}

func findForbiddenJSONKeys(body []byte, forbidden map[string]bool) []string {
	trimmed := bytes.TrimSpace(body)
	if len(trimmed) == 0 || (trimmed[0] != '{' && trimmed[0] != '[') {
		return nil
	}
	decoder := json.NewDecoder(bytes.NewReader(trimmed))
	decoder.UseNumber()
	var value any
	if err := decoder.Decode(&value); err != nil {
		return nil
	}
	found := map[string]struct{}{}
	var walk func(any)
	walk = func(node any) {
		switch typed := node.(type) {
		case map[string]any:
			for key, child := range typed {
				if forbidden[key] {
					found[key] = struct{}{}
				}
				walk(child)
			}
		case []any:
			for _, child := range typed {
				walk(child)
			}
		}
	}
	walk(value)
	if len(found) == 0 {
		return nil
	}
	keys := make([]string, 0, len(found))
	for key := range found {
		keys = append(keys, key)
	}
	// 稳定排序输出，避免测试断言顺序漂移
	for i := 1; i < len(keys); i++ {
		for j := i; j > 0 && keys[j] < keys[j-1]; j-- {
			keys[j], keys[j-1] = keys[j-1], keys[j]
		}
	}
	return keys
}

func ensureLabel(prefix, name string, index int) string {
	if strings.TrimSpace(name) != "" {
		return fmt.Sprintf("%s %s", prefix, name)
	}
	return fmt.Sprintf("%s case#%d", prefix, index)
}
