package generation_test

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"sync/atomic"
	"testing"

	"github.com/k-azv/kurobako/internal/generation"
)

func TestListOptionsCacheRefreshAndFallback(test *testing.T) {
	ctx := context.Background()
	var failing atomic.Bool
	server := httptest.NewServer(http.HandlerFunc(func(writer http.ResponseWriter, request *http.Request) {
		if request.Method != http.MethodPost || request.URL.Path != "/v1/get_voice" {
			http.NotFound(writer, request)
			return
		}
		body, err := io.ReadAll(request.Body)
		if err != nil {
			writer.WriteHeader(http.StatusBadRequest)
			return
		}
		payload := map[string]string{}
		if err := json.Unmarshal(body, &payload); err != nil || payload["voice_type"] != "all" {
			writer.WriteHeader(http.StatusBadRequest)
			return
		}
		if failing.Load() {
			http.Error(writer, "offline", http.StatusInternalServerError)
			return
		}
		_, _ = io.WriteString(writer, `{
			"system_voice":[{"voice_id":"system-a","voice_name":"系统音色 A"},{"voice_id":"system-b","voice_name":"系统音色 B"}],
			"voice_cloning":[{"voice_id":"system-b","voice_name":"重复"},{"voice_id":"clone-c","voice_name":"克隆音色 C"}],
			"voice_generation":[{"voice_id":"design-d","voice_name":"设计音色 D"}]
		}`)
	}))
	defer server.Close()

	dataDir := test.TempDir()
	service := newTestService(test, nil, dataDir)
	provider, err := service.CreateProvider(ctx, generation.CreateProviderInput{
		Name: "音色账号", Track: generation.TrackMedia, PresetID: "minimax", SiteID: "cn",
		BaseURL: server.URL, APIKey: "voice-key-secret",
	})
	if err != nil {
		test.Fatal(err)
	}

	builtin, err := service.ListOptions(ctx, provider.ID, "voice_id", false)
	if err != nil {
		test.Fatal(err)
	}
	if builtin.FromCache || builtin.CachedAt != 0 || !slices.Contains(optionValuesOf(builtin), "male-qn-qingse") {
		test.Fatalf("builtin options = %#v", builtin)
	}

	refreshed, err := service.ListOptions(ctx, provider.ID, "voice_id", true)
	if err != nil {
		test.Fatal(err)
	}
	if refreshed.FromCache || refreshed.CachedAt == 0 {
		test.Fatalf("refresh result = %#v", refreshed)
	}
	if !slices.Equal(optionValuesOf(refreshed), []string{"system-a", "system-b", "clone-c", "design-d"}) {
		test.Fatalf("refreshed options = %#v", refreshed.Options)
	}
	if refreshed.Options[0].Label != "系统音色 A" {
		test.Fatalf("option label = %#v", refreshed.Options[0])
	}

	cachePath := filepath.Join(dataDir, "provider_options.json")
	info, err := os.Stat(cachePath)
	if err != nil {
		test.Fatal(err)
	}
	if info.Mode().Perm() != 0o600 {
		test.Fatalf("cache mode = %o", info.Mode().Perm())
	}
	raw, err := os.ReadFile(cachePath)
	if err != nil {
		test.Fatal(err)
	}
	if strings.Contains(string(raw), "voice-key-secret") {
		test.Fatalf("cache leaked the api key: %s", raw)
	}
	if !strings.Contains(string(raw), "config_fingerprint") || !strings.Contains(string(raw), "system-a") {
		test.Fatalf("cache content = %s", raw)
	}

	cached, err := service.ListOptions(ctx, provider.ID, "voice_id", false)
	if err != nil {
		test.Fatal(err)
	}
	if !cached.FromCache || cached.CachedAt != refreshed.CachedAt || !slices.Equal(optionValuesOf(cached), optionValuesOf(refreshed)) {
		test.Fatalf("cached options = %#v", cached)
	}

	failing.Store(true)
	fallback, err := service.ListOptions(ctx, provider.ID, "voice_id", true)
	if err != nil {
		test.Fatal(err)
	}
	if !fallback.FromCache || fallback.RefreshError == "" || !slices.Equal(optionValuesOf(fallback), optionValuesOf(refreshed)) {
		test.Fatalf("offline fallback = %#v", fallback)
	}

	reloaded := newTestService(test, nil, dataDir)
	reloadedOptions, err := reloaded.ListOptions(ctx, provider.ID, "voice_id", false)
	if err != nil {
		test.Fatal(err)
	}
	if !reloadedOptions.FromCache || reloadedOptions.CachedAt != refreshed.CachedAt {
		test.Fatalf("reloaded cache = %#v", reloadedOptions)
	}

	if _, err := service.UpdateProvider(ctx, generation.UpdateProviderInput{
		ID: provider.ID, Name: "音色账号重命名", Track: generation.TrackMedia, PresetID: "minimax",
		SiteID: "cn", BaseURL: server.URL, KeepAPIKey: true,
	}); err != nil {
		test.Fatal(err)
	}
	afterRename, err := service.ListOptions(ctx, provider.ID, "voice_id", false)
	if err != nil || !afterRename.FromCache {
		test.Fatalf("rename should keep cache: %#v, err = %v", afterRename, err)
	}

	if _, err := service.UpdateProvider(ctx, generation.UpdateProviderInput{
		ID: provider.ID, Name: "音色账号", Track: generation.TrackMedia, PresetID: "minimax",
		SiteID: "cn", BaseURL: server.URL + "/moved", KeepAPIKey: true,
	}); err != nil {
		test.Fatal(err)
	}
	afterMove, err := service.ListOptions(ctx, provider.ID, "voice_id", false)
	if err != nil {
		test.Fatal(err)
	}
	if afterMove.FromCache || !slices.Contains(optionValuesOf(afterMove), "male-qn-qingse") {
		test.Fatalf("connection change should clear cache: %#v", afterMove)
	}
}

func TestListOptionsErrorsAndBuiltinDefaults(test *testing.T) {
	ctx := context.Background()
	service := newTestService(test, nil, test.TempDir())
	if _, err := service.ListOptions(ctx, "missing", "voice_id", false); !errors.Is(err, generation.ErrProviderNotFound) {
		test.Fatalf("missing provider error = %v", err)
	}
	provider := mediaProvider(test, service)
	if _, err := service.ListOptions(ctx, provider.ID, "emotion", false); !errors.Is(err, generation.ErrUnsupportedOptions) {
		test.Fatalf("unsupported option key error = %v", err)
	}
	defaults, err := service.ListOptions(ctx, provider.ID, "voice_id", false)
	if err != nil {
		test.Fatal(err)
	}
	wantDefaults := []string{"male-qn-qingse", "female-shaonv", "female-yujie", "male-qn-jingying", "presenter_male", "presenter_female", "audiobook_male_1", "audiobook_female_1"}
	if !slices.Equal(optionValuesOf(defaults), wantDefaults) {
		test.Fatalf("builtin voices = %v", optionValuesOf(defaults))
	}

	text := textProvider(test, service, "文本", "", generation.ProtocolOpenAIChat, "http://127.0.0.1:9")
	if _, err := service.ListOptions(ctx, text.ID, "voice_id", false); !errors.Is(err, generation.ErrUnsupportedOptions) {
		test.Fatalf("text provider option error = %v", err)
	}
}

func TestListOptionsRejectsMiniMaxBusinessError(test *testing.T) {
	ctx := context.Background()
	server := httptest.NewServer(http.HandlerFunc(func(writer http.ResponseWriter, _ *http.Request) {
		_, _ = io.WriteString(writer, `{"base_resp":{"status_code":1008,"status_msg":"insufficient balance"}}`)
	}))
	defer server.Close()
	service := newTestService(test, nil, test.TempDir())
	provider, err := service.CreateProvider(ctx, generation.CreateProviderInput{
		Name: "音色业务错误账号", Track: generation.TrackMedia, PresetID: "minimax", SiteID: "cn",
		BaseURL: server.URL, APIKey: "voice-key",
	})
	if err != nil {
		test.Fatal(err)
	}
	result, err := service.ListOptions(ctx, provider.ID, "voice_id", true)
	if err == nil || len(result.Options) != 0 ||
		!strings.Contains(err.Error(), "1008") || !strings.Contains(err.Error(), "insufficient balance") {
		test.Fatalf("result = %#v, err = %v", result, err)
	}
}

func TestListOptionsRefreshRejectsChangedProvider(test *testing.T) {
	ctx := context.Background()
	started := make(chan struct{})
	release := make(chan struct{})
	server := httptest.NewServer(http.HandlerFunc(func(writer http.ResponseWriter, _ *http.Request) {
		close(started)
		<-release
		_, _ = io.WriteString(writer, `{"system_voice":[{"voice_id":"system-a","voice_name":"A"}]}`)
	}))
	defer server.Close()
	service := newTestService(test, nil, test.TempDir())
	provider, err := service.CreateProvider(ctx, generation.CreateProviderInput{
		Name: "音色竞态", Track: generation.TrackMedia, PresetID: "minimax", SiteID: "cn", BaseURL: server.URL,
	})
	if err != nil {
		test.Fatal(err)
	}
	type outcome struct {
		result generation.DynamicOptionsResult
		err    error
	}
	done := make(chan outcome, 1)
	go func() {
		result, err := service.ListOptions(context.Background(), provider.ID, "voice_id", true)
		done <- outcome{result: result, err: err}
	}()
	<-started
	if _, err := service.UpdateProvider(ctx, generation.UpdateProviderInput{
		ID: provider.ID, Name: provider.Name, Track: generation.TrackMedia, PresetID: "minimax",
		SiteID: "cn", BaseURL: "http://127.0.0.1:1",
	}); err != nil {
		test.Fatal(err)
	}
	close(release)
	current := <-done
	if !errors.Is(current.err, generation.ErrProviderChanged) {
		test.Fatalf("refresh error = %v", current.err)
	}
	cached, err := service.ListOptions(ctx, provider.ID, "voice_id", false)
	if err != nil {
		test.Fatal(err)
	}
	if cached.FromCache {
		test.Fatalf("stale options were cached: %#v", cached)
	}
}

func optionValuesOf(result generation.DynamicOptionsResult) []string {
	values := make([]string, 0, len(result.Options))
	for _, option := range result.Options {
		values = append(values, option.Value)
	}
	return values
}
