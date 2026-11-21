package generation_test

import (
	"context"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"

	"github.com/egoist/mygo/plugins/sqlite"
	"github.com/k-azv/kurobako/internal/generation"
	"github.com/k-azv/kurobako/internal/platform"
)

func TestProviderCreatePersistsIsolatedFile(test *testing.T) {
	ctx := context.Background()
	dataDir := test.TempDir()
	service := newTestService(test, nil, dataDir)
	summary := mediaProvider(test, service)

	if summary.ID == "" || summary.Name != "MiniMax 主账号" {
		test.Fatalf("summary = %#v", summary)
	}
	if !summary.HasAPIKey || summary.APIKeyMasked == "" || strings.Contains(summary.APIKeyMasked, "6911805898") {
		test.Fatalf("api key masking = %#v", summary)
	}
	if summary.EffectiveBaseURL != "https://api.minimaxi.com" {
		test.Fatalf("effective base url = %q", summary.EffectiveBaseURL)
	}
	for _, want := range []string{"MiniMax-H3", "MiniMax-H3-Image", "speech-2.8-turbo", "music-3.0", "MiniMax-M3"} {
		if !slices.Contains(summary.Models, want) {
			test.Fatalf("models %v missing %s", summary.Models, want)
		}
	}
	if !service.HasProvider(ctx, summary.ID) {
		test.Fatal("created provider is not discoverable")
	}

	providersPath := filepath.Join(dataDir, "providers.json")
	info, err := os.Stat(providersPath)
	if err != nil {
		test.Fatal(err)
	}
	if info.Mode().Perm() != 0o600 {
		test.Fatalf("providers.json mode = %o", info.Mode().Perm())
	}
	raw, err := os.ReadFile(providersPath)
	if err != nil {
		test.Fatal(err)
	}
	if !strings.Contains(string(raw), `"api_key":"test-api-key-0123456789"`) {
		test.Fatalf("providers.json does not store the credential: %s", raw)
	}

	reloaded := newTestService(test, nil, dataDir)
	providers, err := reloaded.ListProviders(ctx)
	if err != nil || len(providers) != 1 || providers[0].ID != summary.ID {
		test.Fatalf("reloaded providers = %#v, err = %v", providers, err)
	}
	if !providers[0].HasAPIKey || providers[0].APIKeyMasked != summary.APIKeyMasked {
		test.Fatalf("reloaded credential view = %#v", providers[0])
	}

	if _, err := service.CreateProvider(ctx, generation.CreateProviderInput{
		Name: "  MiniMax 主账号  ", Track: generation.TrackMedia, PresetID: "minimax", SiteID: "cn",
	}); !errors.Is(err, generation.ErrProviderNameConflict) {
		test.Fatalf("duplicate name error = %v", err)
	}
	if _, err := service.CreateProvider(ctx, generation.CreateProviderInput{
		Name: "MiniMax 国际", Track: generation.TrackMedia, PresetID: "minimax", SiteID: "intl",
	}); err != nil {
		test.Fatal(err)
	}
}

func TestProviderUpdateCredentialSemantics(test *testing.T) {
	ctx := context.Background()
	service := newTestService(test, nil, test.TempDir())
	summary := mediaProvider(test, service)
	base := generation.UpdateProviderInput{
		ID: summary.ID, Name: "MiniMax 主账号", Track: generation.TrackMedia,
		PresetID: "minimax", SiteID: "cn",
	}

	kept, err := service.UpdateProvider(ctx, generation.UpdateProviderInput{
		ID: base.ID, Name: base.Name, Track: base.Track, PresetID: base.PresetID, SiteID: base.SiteID,
		KeepAPIKey: true,
	})
	if err != nil || !kept.HasAPIKey || kept.APIKeyMasked != summary.APIKeyMasked {
		test.Fatalf("keep key = %#v, err = %v", kept, err)
	}

	cleared, err := service.UpdateProvider(ctx, generation.UpdateProviderInput{
		ID: base.ID, Name: "重命名账号", Track: base.Track, PresetID: base.PresetID, SiteID: base.SiteID,
		ClearAPIKey: true,
	})
	if err != nil || cleared.HasAPIKey || cleared.APIKeyMasked != "" || cleared.Name != "重命名账号" {
		test.Fatalf("clear key = %#v, err = %v", cleared, err)
	}

	replaced, err := service.UpdateProvider(ctx, generation.UpdateProviderInput{
		ID: base.ID, Name: base.Name, Track: base.Track, PresetID: base.PresetID, SiteID: base.SiteID,
		APIKey: "rotated-key-value",
	})
	if err != nil || !replaced.HasAPIKey {
		test.Fatalf("replace key = %#v, err = %v", replaced, err)
	}

	if _, err := service.UpdateProvider(ctx, generation.UpdateProviderInput{
		ID: "missing", Name: "x", Track: generation.TrackMedia, PresetID: "minimax", SiteID: "cn",
	}); !errors.Is(err, generation.ErrProviderNotFound) {
		test.Fatalf("missing provider error = %v", err)
	}
	if _, err := service.UpdateProvider(ctx, generation.UpdateProviderInput{
		ID: base.ID, Name: "", Track: generation.TrackMedia, PresetID: "minimax", SiteID: "cn",
	}); !errors.Is(err, generation.ErrInvalidProviderConfig) {
		test.Fatalf("empty name error = %v", err)
	}
}

func TestProviderRejectsInvalidConfiguration(test *testing.T) {
	ctx := context.Background()
	service := newTestService(test, nil, test.TempDir())
	tests := []struct {
		name  string
		input generation.CreateProviderInput
	}{
		{"empty name", generation.CreateProviderInput{Track: generation.TrackMedia, PresetID: "minimax", SiteID: "cn"}},
		{"unknown track", generation.CreateProviderInput{Name: "x", Track: "other"}},
		{"media protocol", generation.CreateProviderInput{Name: "x", Track: generation.TrackMedia, PresetID: "minimax", SiteID: "cn", Protocol: generation.ProtocolOpenAIChat}},
		{"media manual models", generation.CreateProviderInput{Name: "x", Track: generation.TrackMedia, PresetID: "minimax", SiteID: "cn", ManualModels: []string{"custom"}}},
		{"media unknown site", generation.CreateProviderInput{Name: "x", Track: generation.TrackMedia, PresetID: "minimax", SiteID: "moon"}},
		{"media unknown preset", generation.CreateProviderInput{Name: "x", Track: generation.TrackMedia, PresetID: "other", SiteID: "cn"}},
		{"custom text without base", generation.CreateProviderInput{Name: "x", Track: generation.TrackText, Protocol: generation.ProtocolOpenAIChat}},
		{"custom text with site", generation.CreateProviderInput{Name: "x", Track: generation.TrackText, SiteID: "cn", Protocol: generation.ProtocolOpenAIChat, BaseURL: "http://127.0.0.1:8080"}},
		{"text unknown protocol", generation.CreateProviderInput{Name: "x", Track: generation.TrackText, Protocol: "grpc", BaseURL: "http://127.0.0.1:8080"}},
		{"text minimax without site", generation.CreateProviderInput{Name: "x", Track: generation.TrackText, PresetID: "minimax", Protocol: generation.ProtocolOpenAIChat}},
		{"ftp base url", generation.CreateProviderInput{Name: "x", Track: generation.TrackText, Protocol: generation.ProtocolOpenAIChat, BaseURL: "ftp://example.com"}},
		{"query base url", generation.CreateProviderInput{Name: "x", Track: generation.TrackText, Protocol: generation.ProtocolOpenAIChat, BaseURL: "http://example.com?q=1"}},
	}
	for _, current := range tests {
		test.Run(current.name, func(subtest *testing.T) {
			if _, err := service.CreateProvider(ctx, current.input); !errors.Is(err, generation.ErrInvalidProviderConfig) {
				subtest.Fatalf("error = %v, want ErrInvalidProviderConfig", err)
			}
		})
	}
}

func TestProviderRejectsBaseURLUserInfoAndKeepsStoredConfig(test *testing.T) {
	ctx := context.Background()
	dataDir := test.TempDir()
	service := newTestService(test, nil, dataDir)
	created := textProvider(test, service, "安全地址", "", generation.ProtocolOpenAIChat, "http://127.0.0.1:8080")
	unsafePassword := strings.Join([]string{"not", "a", "credential"}, "-")
	for _, baseURL := range []string{
		"http://only-user@example.com",
		"http://user:" + unsafePassword + "@example.com",
		"http://@example.com",
		"http://user:" + unsafePassword + "@example.com/%zz",
	} {
		_, err := service.UpdateProvider(ctx, generation.UpdateProviderInput{
			ID: created.ID, Name: created.Name, Track: generation.TrackText,
			Protocol: generation.ProtocolOpenAIChat, BaseURL: baseURL,
		})
		if !errors.Is(err, generation.ErrInvalidProviderConfig) {
			test.Fatalf("Base URL %q error = %v", baseURL, err)
		}
		if strings.Contains(err.Error(), unsafePassword) {
			test.Fatalf("Base URL error exposed credentials: %v", err)
		}
	}
	current, err := service.GetProviderSummary(ctx, created.ID)
	if err != nil {
		test.Fatal(err)
	}
	if current.BaseURL != "http://127.0.0.1:8080" {
		test.Fatalf("stored Base URL changed after rejection: %#v", current)
	}
}

func TestProviderLoadRejectsBaseURLUserInfo(test *testing.T) {
	dataDir := test.TempDir()
	loadPassword := strings.Join([]string{"not", "a", "credential"}, "-")
	payload := `{"providers":[{
		"id":"unsafe","name":"不安全地址","track":"text","protocol":"openai_chat",
		"base_url":"http://user:` + loadPassword + `@example.com","api_key":"",
		"manual_models":[],"discovered_models":[],"created_at":1,"updated_at":1
	}]}`
	if err := os.WriteFile(filepath.Join(dataDir, "providers.json"), []byte(payload), 0o600); err != nil {
		test.Fatal(err)
	}
	service := newTestService(test, nil, dataDir)
	_, err := service.ListProviders(context.Background())
	if !errors.Is(err, generation.ErrInvalidProviderConfig) {
		test.Fatalf("loaded provider error = %v", err)
	}
	if strings.Contains(err.Error(), loadPassword) {
		test.Fatalf("load error exposed credentials: %v", err)
	}
}

func TestProviderTaskProtection(test *testing.T) {
	ctx := context.Background()
	store := newTaskStore(test)
	service := newTestService(test, store, test.TempDir())
	summary := mediaProvider(test, service)
	insertTask(test, store, "task-1", summary.ID, "running")

	hasTasks, err := service.HasNonTerminalProviderTasks(ctx, summary.ID)
	if err != nil || !hasTasks {
		test.Fatalf("has non-terminal tasks = %v, err = %v", hasTasks, err)
	}
	locked, err := service.GetProviderSummary(ctx, summary.ID)
	if err != nil || !locked.LockedByTasks {
		test.Fatalf("locked summary = %#v, err = %v", locked, err)
	}
	if _, err := service.UpdateProvider(ctx, generation.UpdateProviderInput{
		ID: summary.ID, Name: "允许改名", Track: generation.TrackMedia, PresetID: "minimax", SiteID: "cn",
	}); err != nil {
		test.Fatalf("rename while locked: %v", err)
	}
	if _, err := service.UpdateProvider(ctx, generation.UpdateProviderInput{
		ID: summary.ID, Name: "允许改名", Track: generation.TrackMedia, PresetID: "minimax", SiteID: "intl",
	}); !errors.Is(err, generation.ErrProviderLocked) {
		test.Fatalf("site change while locked = %v", err)
	}
	if _, err := service.UpdateProvider(ctx, generation.UpdateProviderInput{
		ID: summary.ID, Name: "允许改名", Track: generation.TrackMedia, PresetID: "minimax", SiteID: "cn",
		BaseURL: "https://api.minimaxi.com.cn",
	}); !errors.Is(err, generation.ErrProviderLocked) {
		test.Fatalf("base url change while locked = %v", err)
	}
	if _, err := service.UpdateProvider(ctx, generation.UpdateProviderInput{
		ID: summary.ID, Name: "允许改名", Track: generation.TrackMedia, PresetID: "minimax", SiteID: "cn",
		APIKey: "rotated",
	}); !errors.Is(err, generation.ErrProviderKeyConfirmation) {
		test.Fatalf("unconfirmed key change = %v", err)
	}
	if _, err := service.UpdateProvider(ctx, generation.UpdateProviderInput{
		ID: summary.ID, Name: "允许改名", Track: generation.TrackMedia, PresetID: "minimax", SiteID: "cn",
		APIKey: "rotated", ConfirmSameAccount: true,
	}); err != nil {
		test.Fatalf("confirmed key change = %v", err)
	}
	if err := service.DeleteProvider(ctx, summary.ID); !errors.Is(err, generation.ErrProviderLocked) {
		test.Fatalf("delete while locked = %v", err)
	}

	markTaskStatus(test, store, "task-1", "succeeded")
	if err := service.DeleteProvider(ctx, summary.ID); err != nil {
		test.Fatal(err)
	}
	if service.HasProvider(ctx, summary.ID) {
		test.Fatal("deleted provider is still discoverable")
	}
	providers, err := service.ListProviders(ctx)
	if err != nil || len(providers) != 0 {
		test.Fatalf("providers after delete = %#v, err = %v", providers, err)
	}
}

func markTaskStatus(test *testing.T, store *platform.Store, taskID, status string) {
	test.Helper()
	if _, err := store.Transaction(context.Background(), []sqlite.Statement{{
		SQL:  "UPDATE generation_tasks SET status=? WHERE id=?",
		Args: []any{status, taskID},
	}}); err != nil {
		test.Fatal(err)
	}
}

func TestProviderChangesPublish(test *testing.T) {
	ctx := context.Background()
	changes := platform.NewChanges()
	service := generation.New(nil, changes, test.TempDir())
	type event struct {
		resource string
		id       string
		kind     string
	}
	events := []event{}
	unsubscribe := changes.Subscribe(func(change platform.Change) {
		events = append(events, event{resource: change.Resource, id: change.ID, kind: change.Kind})
	})
	defer unsubscribe()
	summary, err := service.CreateProvider(ctx, generation.CreateProviderInput{
		Name: "通知账号", Track: generation.TrackMedia, PresetID: "minimax", SiteID: "cn",
	})
	if err != nil {
		test.Fatal(err)
	}
	if _, err := service.UpdateProvider(ctx, generation.UpdateProviderInput{
		ID: summary.ID, Name: "通知账号", Track: generation.TrackMedia, PresetID: "minimax", SiteID: "intl",
	}); err != nil {
		test.Fatal(err)
	}
	if err := service.DeleteProvider(ctx, summary.ID); err != nil {
		test.Fatal(err)
	}
	wantKinds := []string{"created", "updated", "deleted"}
	if len(events) != len(wantKinds) {
		test.Fatalf("provider events = %#v", events)
	}
	for index, kind := range wantKinds {
		if events[index].resource != platform.ProviderResource || events[index].id != summary.ID || events[index].kind != kind {
			test.Fatalf("provider event %d = %#v", index, events[index])
		}
	}
}

func TestProviderMutationsSucceedWhenOptionsCacheCannotPersist(test *testing.T) {
	for _, action := range []string{"update", "delete"} {
		test.Run(action, func(subtest *testing.T) {
			ctx := context.Background()
			server := httptest.NewServer(http.HandlerFunc(func(writer http.ResponseWriter, _ *http.Request) {
				_, _ = io.WriteString(writer, `{
					"base_resp":{"status_code":0,"status_msg":"success"},
					"system_voice":[{"voice_id":"system-a","voice_name":"系统音色 A"}]
				}`)
			}))
			defer server.Close()
			dataDir := subtest.TempDir()
			changes := platform.NewChanges()
			service := generation.New(nil, changes, dataDir)
			provider, err := service.CreateProvider(ctx, generation.CreateProviderInput{
				Name: "缓存写入失败账号", Track: generation.TrackMedia, PresetID: "minimax", SiteID: "cn",
				BaseURL: server.URL, APIKey: "stored-key",
			})
			if err != nil {
				subtest.Fatal(err)
			}
			if _, err = service.ListOptions(ctx, provider.ID, "voice_id", true); err != nil {
				subtest.Fatal(err)
			}
			cachePath := filepath.Join(dataDir, "provider_options.json")
			if err = os.Remove(cachePath); err != nil {
				subtest.Fatal(err)
			}
			if err = os.Mkdir(cachePath, 0o700); err != nil {
				subtest.Fatal(err)
			}
			events := []platform.Change{}
			unsubscribe := changes.Subscribe(func(change platform.Change) {
				events = append(events, change)
			})
			defer unsubscribe()

			wantKind := "updated"
			switch action {
			case "update":
				summary, updateErr := service.UpdateProvider(ctx, generation.UpdateProviderInput{
					ID: provider.ID, Name: "缓存降级账号", Track: generation.TrackMedia,
					PresetID: "minimax", SiteID: "cn", BaseURL: server.URL + "/moved",
				})
				if updateErr != nil {
					subtest.Fatal(updateErr)
				}
				if summary.Name != "缓存降级账号" || summary.BaseURL != server.URL+"/moved" {
					subtest.Fatalf("updated summary = %#v", summary)
				}
				cached, listErr := service.ListOptions(ctx, provider.ID, "voice_id", false)
				if listErr != nil || cached.FromCache {
					subtest.Fatalf("stale options after endpoint change = %#v, err = %v", cached, listErr)
				}
			case "delete":
				wantKind = "deleted"
				if err = service.DeleteProvider(ctx, provider.ID); err != nil {
					subtest.Fatal(err)
				}
				if service.HasProvider(ctx, provider.ID) {
					subtest.Fatal("deleted provider remains discoverable")
				}
			}
			if len(events) != 1 || events[0].Resource != platform.ProviderResource || events[0].ID != provider.ID || events[0].Kind != wantKind {
				subtest.Fatalf("provider events = %#v", events)
			}

			raw, readErr := os.ReadFile(filepath.Join(dataDir, "providers.json"))
			if readErr != nil {
				subtest.Fatal(readErr)
			}
			if action == "update" && !strings.Contains(string(raw), `"name":"缓存降级账号"`) {
				subtest.Fatalf("providers.json missing update: %s", raw)
			}
			if action == "delete" && strings.Contains(string(raw), provider.ID) {
				subtest.Fatalf("providers.json still contains deleted provider: %s", raw)
			}

			reloaded := generation.New(nil, nil, dataDir)
			reloadedProviders, listErr := reloaded.ListProviders(ctx)
			if action == "update" {
				if listErr != nil || len(reloadedProviders) != 1 || reloadedProviders[0].Name != "缓存降级账号" ||
					reloadedProviders[0].BaseURL != server.URL+"/moved" {
					subtest.Fatalf("reloaded providers = %#v, err = %v", reloadedProviders, listErr)
				}
			} else if listErr != nil || len(reloadedProviders) != 0 {
				subtest.Fatalf("reloaded providers after delete = %#v, err = %v", reloadedProviders, listErr)
			}
		})
	}
}

func TestProviderPersistenceFailureKeepsOptionsCache(test *testing.T) {
	for _, action := range []string{"update", "delete"} {
		test.Run(action, func(subtest *testing.T) {
			ctx := context.Background()
			server := httptest.NewServer(http.HandlerFunc(func(writer http.ResponseWriter, _ *http.Request) {
				_, _ = io.WriteString(writer, `{
					"base_resp":{"status_code":0,"status_msg":"success"},
					"system_voice":[{"voice_id":"system-a","voice_name":"系统音色 A"}]
				}`)
			}))
			defer server.Close()
			dataDir := subtest.TempDir()
			service := newTestService(subtest, nil, dataDir)
			provider, err := service.CreateProvider(ctx, generation.CreateProviderInput{
				Name: "落盘失败账号", Track: generation.TrackMedia, PresetID: "minimax", SiteID: "cn",
				BaseURL: server.URL, APIKey: "stored-key",
			})
			if err != nil {
				subtest.Fatal(err)
			}
			if _, err = service.ListOptions(ctx, provider.ID, "voice_id", true); err != nil {
				subtest.Fatal(err)
			}
			cachePath := filepath.Join(dataDir, "provider_options.json")
			before, err := os.ReadFile(cachePath)
			if err != nil {
				subtest.Fatal(err)
			}
			providersPath := filepath.Join(dataDir, "providers.json")
			if err = os.Remove(providersPath); err != nil {
				subtest.Fatal(err)
			}
			if err = os.Mkdir(providersPath, 0o700); err != nil {
				subtest.Fatal(err)
			}

			switch action {
			case "update":
				_, err = service.UpdateProvider(ctx, generation.UpdateProviderInput{
					ID: provider.ID, Name: provider.Name, Track: generation.TrackMedia,
					PresetID: "minimax", SiteID: "cn", BaseURL: server.URL + "/moved",
				})
			case "delete":
				err = service.DeleteProvider(ctx, provider.ID)
			}
			if err == nil {
				subtest.Fatal("provider mutation unexpectedly succeeded")
			}
			after, readErr := os.ReadFile(cachePath)
			if readErr != nil {
				subtest.Fatal(readErr)
			}
			if string(after) != string(before) {
				subtest.Fatalf("options cache changed after provider persistence failure:\nbefore: %s\nafter: %s", before, after)
			}
			cached, err := service.ListOptions(ctx, provider.ID, "voice_id", false)
			if err != nil || !cached.FromCache || !slices.Equal(optionValuesOf(cached), []string{"system-a"}) {
				subtest.Fatalf("cached options = %#v, err = %v", cached, err)
			}
		})
	}
}
