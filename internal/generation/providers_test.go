package generation_test

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"

	"github.com/egoist/mygo/plugins/sqlite"
	"github.com/k-azv/kurobako/internal/generation"
	"github.com/k-azv/kurobako/internal/platform"
	"github.com/k-azv/kurobako/internal/testkit"
)

func TestProviderCreateAndCredentialSemantics(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	dir := t.TempDir()
	service := newTestService(t, nil, dir)
	summary := mediaProvider(t, service)

	if summary.ID == "" || summary.Name != "MiniMax 主账号" || !summary.HasAPIKey || summary.APIKeyMasked == "" ||
		strings.Contains(summary.APIKeyMasked, "0123456789") || summary.EffectiveBaseURL != "https://api.minimaxi.com" || !service.HasProvider(ctx, summary.ID) {
		t.Fatalf("summary = %#v", summary)
	}
	for _, want := range []string{"MiniMax-H3", "MiniMax-H3-Image", "speech-2.8-turbo", "music-3.0", "MiniMax-M3"} {
		if !slices.Contains(summary.Models, want) {
			t.Fatalf("models %v missing %s", summary.Models, want)
		}
	}

	providersPath := filepath.Join(dir, "providers.json")
	info, err := os.Stat(providersPath)
	raw, rErr := os.ReadFile(providersPath)
	if err != nil || rErr != nil || info.Mode().Perm() != 0o600 || !strings.Contains(string(raw), `"api_key":"test-api-key-0123456789"`) {
		t.Fatalf("providers.json stat/read=%v/%v raw=%s", err, rErr, raw)
	}
	if providers, err := newTestService(t, nil, dir).ListProviders(ctx); err != nil || len(providers) != 1 ||
		providers[0].ID != summary.ID || !providers[0].HasAPIKey || providers[0].APIKeyMasked != summary.APIKeyMasked {
		t.Fatalf("reloaded = %#v, %v", providers, err)
	}
	if _, err := service.CreateProvider(ctx, generation.CreateProviderInput{Name: "  MiniMax 主账号  ", Track: generation.TrackMedia, PresetID: "minimax", SiteID: "cn"}); !errors.Is(err, generation.ErrProviderNameConflict) {
		t.Fatalf("duplicate name err = %v", err)
	}
	mustCreateProvider(t, service, generation.CreateProviderInput{Name: "MiniMax 国际", Track: generation.TrackMedia, PresetID: "minimax", SiteID: "intl"})

	kept := mustUpdateProvider(t, service, generation.UpdateProviderInput{ID: summary.ID, Name: summary.Name, Track: generation.TrackMedia, PresetID: "minimax", SiteID: "cn", KeepAPIKey: true})
	cleared := mustUpdateProvider(t, service, generation.UpdateProviderInput{ID: summary.ID, Name: "重命名账号", Track: generation.TrackMedia, PresetID: "minimax", SiteID: "cn", ClearAPIKey: true})
	replaced := mustUpdateProvider(t, service, generation.UpdateProviderInput{ID: summary.ID, Name: summary.Name, Track: generation.TrackMedia, PresetID: "minimax", SiteID: "cn", APIKey: "rotated-key-value"})
	if !kept.HasAPIKey || kept.APIKeyMasked != summary.APIKeyMasked || cleared.HasAPIKey || cleared.APIKeyMasked != "" || cleared.Name != "重命名账号" || !replaced.HasAPIKey {
		t.Fatalf("credential updates kept=%#v cleared=%#v replaced=%#v", kept, cleared, replaced)
	}
	if _, err := service.UpdateProvider(ctx, generation.UpdateProviderInput{ID: "missing", Name: "x", Track: generation.TrackMedia, PresetID: "minimax", SiteID: "cn"}); !errors.Is(err, generation.ErrProviderNotFound) {
		t.Fatalf("missing err = %v", err)
	}
	if _, err := service.UpdateProvider(ctx, generation.UpdateProviderInput{ID: summary.ID, Name: "", Track: generation.TrackMedia, PresetID: "minimax", SiteID: "cn"}); !errors.Is(err, generation.ErrInvalidProviderConfig) {
		t.Fatalf("empty name err = %v", err)
	}
	if _, err := service.UpdateProvider(ctx, generation.UpdateProviderInput{ID: summary.ID, Name: summary.Name, Track: generation.TrackMedia, PresetID: "minimax", SiteID: "cn", KeepAPIKey: true, ClearAPIKey: true}); !errors.Is(err, generation.ErrInvalidProviderConfig) {
		t.Fatalf("conflicting key flags err = %v", err)
	} else if appErr := appErrorCode(t, err); appErr.Code != "provider_key_keep_and_clear" {
		t.Fatalf("conflicting key flags code = %q", appErr.Code)
	}
}

func TestProviderConfigAndUserInfoValidation(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	service := newTestService(t, nil, t.TempDir())
	for _, tc := range []struct {
		name     string
		input    generation.CreateProviderInput
		wantCode string
	}{
		{"empty name", generation.CreateProviderInput{Track: generation.TrackMedia, PresetID: "minimax", SiteID: "cn"}, "provider_name_required"},
		{"unknown track", generation.CreateProviderInput{Name: "x", Track: "other"}, "provider_invalid_track"},
		{"media protocol", generation.CreateProviderInput{Name: "x", Track: generation.TrackMedia, PresetID: "minimax", SiteID: "cn", Protocol: generation.ProtocolOpenAIChat}, "provider_media_preset_no_protocol"},
		{"media manual models", generation.CreateProviderInput{Name: "x", Track: generation.TrackMedia, PresetID: "minimax", SiteID: "cn", ManualModels: []string{"custom"}}, "provider_media_preset_no_manual_models"},
		{"media unknown site", generation.CreateProviderInput{Name: "x", Track: generation.TrackMedia, PresetID: "minimax", SiteID: "moon"}, "provider_invalid_site"},
		{"media unknown preset", generation.CreateProviderInput{Name: "x", Track: generation.TrackMedia, PresetID: "other", SiteID: "cn"}, "provider_media_preset_required"},
		{"custom text without base", generation.CreateProviderInput{Name: "x", Track: generation.TrackText, Protocol: generation.ProtocolOpenAIChat}, "provider_base_url_required"},
		{"custom text with site", generation.CreateProviderInput{Name: "x", Track: generation.TrackText, SiteID: "cn", Protocol: generation.ProtocolOpenAIChat, BaseURL: "http://127.0.0.1:8080"}, "provider_custom_no_site"},
		{"text unknown protocol", generation.CreateProviderInput{Name: "x", Track: generation.TrackText, Protocol: "grpc", BaseURL: "http://127.0.0.1:8080"}, "provider_invalid_protocol"},
		{"text minimax without site", generation.CreateProviderInput{Name: "x", Track: generation.TrackText, PresetID: "minimax", Protocol: generation.ProtocolOpenAIChat}, "provider_invalid_site"},
		{"ftp base url", generation.CreateProviderInput{Name: "x", Track: generation.TrackText, Protocol: generation.ProtocolOpenAIChat, BaseURL: "ftp://example.com"}, "provider_base_url_scheme"},
		{"query base url", generation.CreateProviderInput{Name: "x", Track: generation.TrackText, Protocol: generation.ProtocolOpenAIChat, BaseURL: "http://example.com?q=1"}, "provider_base_url_has_query_or_fragment"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			_, err := service.CreateProvider(ctx, tc.input)
			if !errors.Is(err, generation.ErrInvalidProviderConfig) {
				t.Fatalf("error = %v, want ErrInvalidProviderConfig", err)
			}
			if appErr := appErrorCode(t, err); appErr.Code != tc.wantCode {
				t.Fatalf("error code = %q, want %q", appErr.Code, tc.wantCode)
			}
		})
	}

	secret := strings.Join([]string{"not", "a", "credential"}, "-")
	created := textProvider(t, service, "安全地址", "", generation.ProtocolOpenAIChat, "http://127.0.0.1:8080")
	for _, u := range []string{"http://only-user@example.com", "http://user:" + secret + "@example.com", "http://@example.com", "http://user:" + secret + "@example.com/%zz"} {
		_, err := service.UpdateProvider(ctx, generation.UpdateProviderInput{ID: created.ID, Name: created.Name, Track: generation.TrackText, Protocol: generation.ProtocolOpenAIChat, BaseURL: u})
		if !errors.Is(err, generation.ErrInvalidProviderConfig) || strings.Contains(err.Error(), secret) {
			t.Fatalf("baseURL %q err = %v", u, err)
		}
	}
	if cur, err := service.GetProviderSummary(ctx, created.ID); err != nil || cur.BaseURL != "http://127.0.0.1:8080" {
		t.Fatalf("stored BaseURL changed: %#v, %v", cur, err)
	}
	dir := t.TempDir()
	noErr(t, os.WriteFile(filepath.Join(dir, "providers.json"), []byte(`{"providers":[{"id":"unsafe","name":"不安全地址","track":"text","protocol":"openai_chat","base_url":"http://user:`+secret+`@example.com","api_key":"","manual_models":[],"discovered_models":[],"created_at":1,"updated_at":1}]}`), 0o600))
	if _, err := newTestService(t, nil, dir).ListProviders(ctx); !errors.Is(err, generation.ErrInvalidProviderConfig) || strings.Contains(err.Error(), secret) {
		t.Fatalf("load err = %v", err)
	}
}

func TestProviderTaskProtectionAndChanges(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	store := newTaskStore(t)
	changes := testkit.NewChanges(t)
	rec := testkit.NewChangeRecorder(t, changes)
	service := generation.New(store, changes, t.TempDir())
	summary := mediaProvider(t, service)
	insertTask(t, store, "task-1", summary.ID, "running")

	locked, lErr := service.GetProviderSummary(ctx, summary.ID)
	if has, err := service.HasNonTerminalProviderTasks(ctx, summary.ID); err != nil || lErr != nil || !has || !locked.LockedByTasks {
		t.Fatalf("locked check failed: has=%v errs=%v/%v", has, err, lErr)
	}
	mustUpdateProvider(t, service, generation.UpdateProviderInput{ID: summary.ID, Name: "允许改名", Track: generation.TrackMedia, PresetID: "minimax", SiteID: "cn"})
	for _, tc := range []struct {
		in      generation.UpdateProviderInput
		wantErr error
	}{
		{generation.UpdateProviderInput{ID: summary.ID, Name: "允许改名", Track: generation.TrackMedia, PresetID: "minimax", SiteID: "intl"}, generation.ErrProviderLocked},
		{generation.UpdateProviderInput{ID: summary.ID, Name: "允许改名", Track: generation.TrackMedia, PresetID: "minimax", SiteID: "cn", BaseURL: "https://api.minimaxi.com.cn"}, generation.ErrProviderLocked},
		{generation.UpdateProviderInput{ID: summary.ID, Name: "允许改名", Track: generation.TrackMedia, PresetID: "minimax", SiteID: "cn", APIKey: "rotated"}, generation.ErrProviderKeyConfirmation},
	} {
		if _, err := service.UpdateProvider(ctx, tc.in); !errors.Is(err, tc.wantErr) {
			t.Fatalf("update while locked = %v, want %v", err, tc.wantErr)
		}
	}
	mustUpdateProvider(t, service, generation.UpdateProviderInput{ID: summary.ID, Name: "允许改名", Track: generation.TrackMedia, PresetID: "minimax", SiteID: "cn", APIKey: "rotated", ConfirmSameAccount: true})
	if err := service.DeleteProvider(ctx, summary.ID); !errors.Is(err, generation.ErrProviderLocked) {
		t.Fatalf("delete while locked = %v", err)
	}
	mustExec(t, store, sqlite.Statement{SQL: "UPDATE generation_tasks SET status='succeeded' WHERE id='task-1'"})
	noErr(t, service.DeleteProvider(ctx, summary.ID))
	if providers, err := service.ListProviders(ctx); err != nil || len(providers) != 0 || service.HasProvider(ctx, summary.ID) {
		t.Fatalf("providers after delete = %#v, %v", providers, err)
	}
	want := []platform.Change{
		{Resource: platform.ProviderResource, ID: summary.ID, Kind: "created"},
		{Resource: platform.ProviderResource, ID: summary.ID, Kind: "updated"},
		{Resource: platform.ProviderResource, ID: summary.ID, Kind: "updated"},
		{Resource: platform.ProviderResource, ID: summary.ID, Kind: "deleted"},
	}
	assertChangesMatch(t, rec.Snapshot(), want)
}

func assertChangesMatch(t *testing.T, got, want []platform.Change) {
	t.Helper()
	if len(got) != len(want) {
		t.Fatalf("events = %#v, want %#v", got, want)
	}
	var prevRev uint64
	for i := range want {
		if got[i].Resource != want[i].Resource || got[i].ID != want[i].ID || got[i].Kind != want[i].Kind || got[i].Revision <= prevRev {
			t.Fatalf("events = %#v, want %#v (monotonic revision)", got, want)
		}
		prevRev = got[i].Revision
	}
}

func TestProviderAndOptionsCacheFaultIsolation(t *testing.T) {
	t.Parallel()
	for _, tc := range []struct{ name, blockFile, action string }{
		{"cache fail on update", "provider_options.json", "update"},
		{"cache fail on delete", "provider_options.json", "delete"},
		{"providers fail on update", "providers.json", "update"},
		{"providers fail on delete", "providers.json", "delete"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			ctx := context.Background()
			fake := testkit.NewMiniMaxFakeServer(t)
			dir := t.TempDir()
			changes := testkit.NewChanges(t)
			rec := testkit.NewChangeRecorder(t, changes)
			service := generation.New(nil, changes, dir)
			p := mustCreateProvider(t, service, generation.CreateProviderInput{
				Name: "故障隔离账号", Track: generation.TrackMedia, PresetID: "minimax", SiteID: "cn", BaseURL: fake.URL(), APIKey: "stored-key",
			})
			_, err := service.ListOptions(ctx, p.ID, "voice_id", true)
			noErr(t, err)
			cacheBefore, err := os.ReadFile(filepath.Join(dir, "provider_options.json"))
			noErr(t, err)
			blockPath := filepath.Join(dir, tc.blockFile)
			noErr(t, os.Remove(blockPath))
			noErr(t, os.Mkdir(blockPath, 0o700))
			rec.Reset()

			if tc.action == "update" {
				_, err = service.UpdateProvider(ctx, generation.UpdateProviderInput{ID: p.ID, Name: "降级账号", Track: generation.TrackMedia, PresetID: "minimax", SiteID: "cn", BaseURL: fake.URL() + "/moved"})
			} else {
				err = service.DeleteProvider(ctx, p.ID)
			}
			if tc.blockFile == "providers.json" {
				if err == nil {
					t.Fatal("mutation unexpectedly succeeded")
				}
				if after, rErr := os.ReadFile(filepath.Join(dir, "provider_options.json")); rErr != nil || string(after) != string(cacheBefore) {
					t.Fatal("options cache mutated on provider persistence failure")
				}
				if cached, lErr := service.ListOptions(ctx, p.ID, "voice_id", false); lErr != nil || !cached.FromCache || !slices.Equal(optionValuesOf(cached), []string{"sys-voice-1"}) {
					t.Fatalf("cached = %#v, %v", cached, lErr)
				}
				return
			}
			noErr(t, err)
			wantKind := "updated"
			if tc.action == "delete" {
				wantKind = "deleted"
				if service.HasProvider(ctx, p.ID) {
					t.Fatal("deleted provider remains discoverable")
				}
			} else if cached, lErr := service.ListOptions(ctx, p.ID, "voice_id", false); lErr != nil || cached.FromCache {
				t.Fatalf("stale cache after move: %#v, %v", cached, lErr)
			}
			assertChangesMatch(t, rec.Snapshot(), []platform.Change{{Resource: platform.ProviderResource, ID: p.ID, Kind: wantKind}})
			reloaded, err := generation.New(nil, nil, dir).ListProviders(ctx)
			noErr(t, err)
			if (tc.action == "update" && (len(reloaded) != 1 || reloaded[0].Name != "降级账号" || reloaded[0].BaseURL != fake.URL()+"/moved")) ||
				(tc.action == "delete" && len(reloaded) != 0) {
				t.Fatalf("reloaded = %#v", reloaded)
			}
		})
	}
}
