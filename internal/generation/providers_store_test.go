package generation_test

import (
	"context"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"runtime"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/egoist/mygo/plugins/sqlite"
	"github.com/k-azv/kurobako/internal/asset"
	"github.com/k-azv/kurobako/internal/generation"
	"github.com/k-azv/kurobako/internal/platform"
	"github.com/k-azv/kurobako/internal/testkit"
)

func modelInputsFromSummary(summary generation.ProviderSummary) []generation.ProviderModelInput {
	inputs := make([]generation.ProviderModelInput, 0, len(summary.Models))
	for _, model := range summary.Models {
		if !model.Enabled && !model.Configured {
			continue
		}
		var text *generation.TextModelInput
		if model.NodeKind == generation.NodeKindText && model.Configured && model.Text != nil {
			text = &generation.TextModelInput{SameAs: model.Text.SameAs, Overrides: model.Text.Overrides}
		}
		input := generation.ProviderModelInput{
			ModelID:  model.ModelID,
			NodeKind: model.NodeKind,
			Source:   model.Source,
			Enabled:  model.Enabled,
			Alias:    model.Alias,
			Binding:  model.Binding,
			Text:     text,
		}
		inputs = append(inputs, input)
	}
	return inputs
}

func findModelView(summary generation.ProviderSummary, modelID string) (generation.ProviderModelView, bool) {
	for _, model := range summary.Models {
		if model.ModelID == modelID {
			return model, true
		}
	}
	return generation.ProviderModelView{}, false
}

func TestProviderStoreCRUDAtomicWriteAndBackupRotation(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	dataDir := filepath.Join(t.TempDir(), "data")
	service := newTestService(t, nil, dataDir)
	summary := mustCreateProvider(t, service, generation.CreateProviderInput{
		Name: "  MiniMax 主号  ", PresetID: "minimax", SiteID: "cn", APIKey: "secret-create-123456",
		Models: []generation.ProviderModelInput{
			{ModelID: "MiniMax-H3", NodeKind: generation.NodeKindVideo, Source: generation.ModelSourceBuiltin, Enabled: true},
			{ModelID: "MiniMax-M3", NodeKind: generation.NodeKindText, Source: generation.ModelSourceBuiltin, Enabled: true},
		},
	})
	if summary.ID == "" || summary.Name != "MiniMax 主号" || summary.PresetID != "minimax" ||
		summary.SiteID != "cn" || summary.EffectiveBaseURL != "https://api.minimaxi.com" ||
		!summary.HasAPIKey || summary.APIKeyMasked == "" || strings.Contains(summary.APIKeyMasked, "btyjok") ||
		summary.ActiveTaskCount != 0 || summary.SupportsDiscovery {
		t.Fatalf("summary = %#v", summary)
	}
	h3, ok := findModelView(summary, "MiniMax-H3")
	if !ok || !h3.Enabled || h3.NodeKind != generation.NodeKindVideo || h3.Source != generation.ModelSourceBuiltin ||
		h3.Binding != "model/minimax/MiniMax-H3" || h3.BindingStatus != generation.BindingStatusResolved ||
		h3.BindingDisplayName != "MiniMax Video V2" || h3.CanConfigure || h3.CanDelete {
		t.Fatalf("H3 view = %#v", h3)
	}
	m3, ok := findModelView(summary, "MiniMax-M3")
	if !ok || !m3.Enabled || !m3.Configured || m3.Binding != "llm/openai_chat" || m3.BindingStatus != generation.BindingStatusResolved ||
		m3.BindingDisplayName != "OpenAI Chat" || !m3.CanConfigure || m3.CanDelete || m3.Text == nil ||
		m3.Text.SameAs != "MiniMax-M3" || m3.Text.Baseline == nil {
		t.Fatalf("M3 view = %#v", m3)
	}
	disabled, ok := findModelView(summary, "image-01")
	if !ok || disabled.Enabled || disabled.Source != generation.ModelSourceBuiltin || disabled.CanDelete {
		t.Fatalf("image-01 view = %#v", disabled)
	}

	info, err := os.Stat(dataDir)
	if err != nil || (runtime.GOOS != "windows" && info.Mode().Perm() != 0o700) {
		t.Fatalf("data dir mode = %v, err=%v", info, err)
	}
	providersPath := filepath.Join(dataDir, "providers.json")
	raw, err := os.ReadFile(providersPath)
	if err != nil {
		t.Fatal(err)
	}
	fileInfo, err := os.Stat(providersPath)
	if err != nil || (runtime.GOOS != "windows" && fileInfo.Mode().Perm() != 0o600) {
		t.Fatalf("providers.json mode = %v, err=%v", fileInfo, err)
	}
	if !strings.HasPrefix(string(raw), "{\n  \"schema_version\": 1,\n  \"providers\": [") || !strings.HasSuffix(string(raw), "\n") {
		t.Fatalf("providers.json formatting = %q", raw)
	}
	var decoded generation.ProviderConfigFile
	noErr(t, json.Unmarshal(raw, &decoded))
	if decoded.SchemaVersion != 1 || len(decoded.Providers) != 1 || len(decoded.Providers[0].Models) != 2 ||
		decoded.Providers[0].Models[0].Binding != "" || decoded.Providers[0].Models[0].NodeKind != generation.NodeKindVideo {
		t.Fatalf("persisted = %#v", decoded)
	}

	second := mustCreateProvider(t, service, generation.CreateProviderInput{
		Name: "第二账号", PresetID: "minimax", SiteID: "intl", APIKey: "secret-second-123456",
	})
	backupPath := filepath.Join(dataDir, "providers.json.bak")
	backup, err := os.ReadFile(backupPath)
	if err != nil || string(backup) != string(raw) {
		t.Fatalf("backup mismatch err=%v backup=%q", err, backup)
	}
	if info, err := os.Stat(backupPath); err != nil || (runtime.GOOS != "windows" && info.Mode().Perm() != 0o600) {
		t.Fatalf("backup mode = %v, err=%v", info, err)
	}

	kept := mustUpdateProvider(t, service, generation.UpdateProviderInput{
		ID: summary.ID, Name: "改名账号", SiteID: "cn", APIKeyMode: generation.UpdateAPIKeyModeKeep,
		APIKey: "should-be-ignored", Models: modelInputsFromSummary(mustProviderSummary(t, service, summary.ID)),
	})
	if kept.Name != "改名账号" || kept.APIKeyMasked != summary.APIKeyMasked {
		t.Fatalf("keep update = %#v", kept)
	}
	replaced := mustUpdateProvider(t, service, generation.UpdateProviderInput{
		ID: summary.ID, Name: "改名账号", SiteID: "cn", APIKeyMode: generation.UpdateAPIKeyModeReplace,
		APIKey: "  rotated-key-987654  ", Models: modelInputsFromSummary(kept),
	})
	if replaced.APIKeyMasked == summary.APIKeyMasked || !replaced.HasAPIKey || replaced.APIKeyMasked == "" {
		t.Fatalf("replace update = %#v", replaced)
	}
	reloadedRaw, err := os.ReadFile(providersPath)
	if err != nil || !strings.Contains(string(reloadedRaw), `"api_key": "rotated-key-987654"`) {
		t.Fatalf("rotated key persisted raw=%s err=%v", reloadedRaw, err)
	}
	clearedByReplace := mustUpdateProvider(t, service, generation.UpdateProviderInput{
		ID: summary.ID, Name: "改名账号", SiteID: "cn", APIKeyMode: generation.UpdateAPIKeyModeReplace,
		APIKey: "", Models: modelInputsFromSummary(replaced),
	})
	if clearedByReplace.HasAPIKey || clearedByReplace.APIKeyMasked != "" {
		t.Fatalf("replace empty = %#v", clearedByReplace)
	}
	restored := mustUpdateProvider(t, service, generation.UpdateProviderInput{
		ID: summary.ID, Name: "改名账号", SiteID: "cn", APIKeyMode: generation.UpdateAPIKeyModeReplace,
		APIKey: "restored-key-987654", Models: modelInputsFromSummary(clearedByReplace),
	})
	cleared := mustUpdateProvider(t, service, generation.UpdateProviderInput{
		ID: summary.ID, Name: "改名账号", SiteID: "cn", APIKeyMode: generation.UpdateAPIKeyModeClear,
		APIKey: "ignored", Models: modelInputsFromSummary(restored),
	})
	if cleared.HasAPIKey {
		t.Fatalf("clear update = %#v", cleared)
	}
	if _, err := service.UpdateProvider(ctx, generation.UpdateProviderInput{
		ID: summary.ID, Name: "改名账号", SiteID: "cn", APIKeyMode: "",
	}); !errors.Is(err, generation.ErrInvalidProviderConfig) || appErrorCode(t, err).Code != "provider_config_invalid" {
		t.Fatalf("invalid api_key_mode err = %v", err)
	}
	if _, err := service.UpdateProvider(ctx, generation.UpdateProviderInput{
		ID: summary.ID, Name: "改名账号", PresetID: "other", SiteID: "cn", APIKeyMode: generation.UpdateAPIKeyModeKeep,
	}); !errors.Is(err, generation.ErrProviderIdentityImmutable) || appErrorCode(t, err).Code != "provider_identity_immutable" {
		t.Fatalf("preset tamper err = %v", err)
	}

	// 损坏的主文件写前不得覆盖合法 .bak
	backupBeforeCorrupt, err := os.ReadFile(backupPath)
	if err != nil {
		t.Fatal(err)
	}
	noErr(t, os.WriteFile(providersPath, []byte("{broken"), 0o600))
	mustUpdateProvider(t, service, generation.UpdateProviderInput{
		ID: summary.ID, Name: "改名账号", SiteID: "cn", APIKeyMode: generation.UpdateAPIKeyModeKeep,
		Models: modelInputsFromSummary(cleared),
	})
	backupAfter, err := os.ReadFile(backupPath)
	if err != nil || string(backupAfter) != string(backupBeforeCorrupt) {
		t.Fatalf("backup overwritten by corrupt primary: err=%v", err)
	}

	reloaded := newTestService(t, nil, dataDir)
	state, err := reloaded.GetProvidersState(ctx)
	noErr(t, err)
	if state.Status != generation.ProviderStoreStatusReady || len(state.Providers) != 2 || state.Recovery != nil || state.Protection != nil {
		t.Fatalf("reloaded state = %#v", state)
	}
	found := false
	for _, provider := range state.Providers {
		if provider.ID == summary.ID {
			found = provider.Name == "改名账号" && !provider.HasAPIKey && provider.SiteID == "cn"
			if !found {
				t.Fatalf("reloaded provider = %#v", provider)
			}
			h3Reloaded, _ := findModelView(provider, "MiniMax-H3")
			if !h3Reloaded.Enabled {
				t.Fatalf("reloaded models = %#v", provider.Models)
			}
		}
	}
	if !found {
		t.Fatalf("provider %s missing after reload", summary.ID)
	}
	if _, err := service.CreateProvider(ctx, generation.CreateProviderInput{
		Name: "改名账号", PresetID: "minimax", SiteID: "cn",
	}); !errors.Is(err, generation.ErrProviderNameConflict) {
		t.Fatalf("duplicate name err = %v", err)
	}
	if second.ID == summary.ID {
		t.Fatal("duplicate provider IDs")
	}
}

func mustProviderSummary(t *testing.T, s *generation.Service, id string) generation.ProviderSummary {
	t.Helper()
	state, err := s.GetProvidersState(context.Background())
	noErr(t, err)
	for _, provider := range state.Providers {
		if provider.ID == id {
			return provider
		}
	}
	t.Fatalf("provider %s missing", id)
	return generation.ProviderSummary{}
}

func TestProviderSelfHealAndRecoveryNoticeLifecycle(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	dataDir := t.TempDir()
	service := newTestService(t, nil, dataDir)
	summary := mustCreateProvider(t, service, generation.CreateProviderInput{
		Name: "自愈账号", PresetID: "minimax", SiteID: "cn", APIKey: "self-heal-secret-123456",
	})
	primaryPath := filepath.Join(dataDir, "providers.json")
	backupPath := filepath.Join(dataDir, "providers.json.bak")
	valid, err := os.ReadFile(primaryPath)
	noErr(t, err)
	noErr(t, os.WriteFile(backupPath, valid, 0o600))
	corrupt := []byte(`{"schema_version": 1, "providers": [`)
	noErr(t, os.WriteFile(primaryPath, corrupt, 0o600))

	recovered := newTestService(t, nil, dataDir)
	state, err := recovered.GetProvidersState(ctx)
	noErr(t, err)
	if state.Status != generation.ProviderStoreStatusRecoveredFromBackup || len(state.Providers) != 1 ||
		state.Recovery == nil || state.Protection != nil {
		t.Fatalf("recovered state = %#v", state)
	}
	notice := state.Recovery
	if notice.EventID == "" || notice.CorruptFileID == "" || notice.RecoveredAt <= 0 ||
		!strings.Contains(filepath.Base(notice.CorruptBackupPath), "providers.json.corrupt.") {
		t.Fatalf("recovery notice = %#v", notice)
	}
	archiveBytes, err := os.ReadFile(notice.CorruptBackupPath)
	if err != nil || string(archiveBytes) != string(corrupt) {
		t.Fatalf("corrupt archive err=%v bytes=%q", err, archiveBytes)
	}
	restored, err := os.ReadFile(primaryPath)
	if err != nil || string(restored) != string(valid) {
		t.Fatalf("restored primary err=%v", err)
	}
	resolved, err := recovered.ResolveConfigFileTarget(generation.ProviderConfigFileTarget{Kind: "corrupt", FileID: notice.CorruptFileID})
	if err != nil || resolved != notice.CorruptBackupPath {
		t.Fatalf("resolve corrupt archive = %q, %v", resolved, err)
	}

	// 无自愈重载清除恢复提示
	state, err = recovered.ReloadProviders(ctx)
	noErr(t, err)
	if state.Status != generation.ProviderStoreStatusReady || state.Recovery != nil {
		t.Fatalf("reload without heal state = %#v", state)
	}

	// 同一会话再次自愈签发新 event_id 与新损坏备份
	noErr(t, os.WriteFile(primaryPath, corrupt, 0o600))
	state, err = recovered.ReloadProviders(ctx)
	noErr(t, err)
	if state.Status != generation.ProviderStoreStatusRecoveredFromBackup || state.Recovery == nil ||
		state.Recovery.EventID == notice.EventID || state.Recovery.CorruptBackupPath == notice.CorruptBackupPath {
		t.Fatalf("second recovery state = %#v", state)
	}
	secondNotice := state.Recovery

	// 正常写盘清除恢复提示
	updated := mustUpdateProvider(t, recovered, generation.UpdateProviderInput{
		ID: summary.ID, Name: "自愈后改名", SiteID: "cn", APIKeyMode: generation.UpdateAPIKeyModeKeep,
		Models: modelInputsFromSummary(mustProviderSummary(t, recovered, summary.ID)),
	})
	if updated.Name != "自愈后改名" {
		t.Fatalf("updated = %#v", updated)
	}
	state, err = recovered.GetProvidersState(ctx)
	noErr(t, err)
	if state.Status != generation.ProviderStoreStatusReady || state.Recovery != nil {
		t.Fatalf("write did not clear recovery: %#v", state)
	}
	if _, err := recovered.ResolveConfigFileTarget(generation.ProviderConfigFileTarget{Kind: "corrupt", FileID: secondNotice.CorruptFileID}); err != nil {
		t.Fatalf("previous corrupt archive unavailable: %v", err)
	}

	// 损坏主文件 + 非法 .bak 进入只读保护
	protectedDir := t.TempDir()
	noErr(t, os.WriteFile(filepath.Join(protectedDir, "providers.json"), []byte(`{"schema_version": 1, "providers": [{"id":"x","name":"x","api_key":"top-secret-key"`), 0o600))
	noErr(t, os.WriteFile(filepath.Join(protectedDir, "providers.json.bak"), []byte(`{"schema_version": 0, "providers": []}`), 0o600))
	protected := newTestService(t, nil, protectedDir)
	protectedState, err := protected.GetProvidersState(ctx)
	noErr(t, err)
	if protectedState.Status != generation.ProviderStoreStatusReadOnlyProtected || protectedState.Protection == nil ||
		len(protectedState.Providers) != 0 || protectedState.Recovery != nil {
		t.Fatalf("protected state = %#v", protectedState)
	}
	for _, file := range protectedState.Protection.Files {
		if strings.Contains(file.ParseError, "top-secret-key") {
			t.Fatalf("parse error leaked secret: %#v", file)
		}
	}
}

func TestProviderStoreSelfHealsMissingPrimaryFromBackup(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	dataDir := t.TempDir()
	primaryPath := filepath.Join(dataDir, "providers.json")
	backupPath := filepath.Join(dataDir, "providers.json.bak")
	validBackup := []byte(`{"schema_version":1,"providers":[{"id":"prov-bak","name":"备份账号","base_url":"https://backup.example.com/v1","api_key":"backup-key","models":[]}]}`)
	noErr(t, os.WriteFile(backupPath, validBackup, 0o600))

	service := newTestService(t, nil, dataDir)
	state, err := service.GetProvidersState(ctx)
	noErr(t, err)
	if state.Status != generation.ProviderStoreStatusRecoveredFromBackup ||
		len(state.Providers) != 1 || state.Providers[0].ID != "prov-bak" ||
		state.Protection != nil || state.Recovery == nil {
		t.Fatalf("self-healed state = %#v", state)
	}
	if state.Recovery.CorruptBackupPath != "" || state.Recovery.CorruptFileID != "" {
		t.Fatalf("missing primary produced corrupt archive notice: %#v", state.Recovery)
	}
	restored, err := os.ReadFile(primaryPath)
	noErr(t, err)
	if string(restored) != string(validBackup) {
		t.Fatalf("restored primary = %q", restored)
	}
	entries, err := os.ReadDir(dataDir)
	noErr(t, err)
	for _, entry := range entries {
		if strings.HasPrefix(entry.Name(), "providers.json.corrupt.") {
			t.Fatalf("unexpected corrupt archive for missing primary: %s", entry.Name())
		}
	}

	// 主文件与备份均缺失仍按首次空启动处理
	emptyDir := t.TempDir()
	emptyService := newTestService(t, nil, emptyDir)
	emptyState, err := emptyService.GetProvidersState(ctx)
	noErr(t, err)
	if emptyState.Status != generation.ProviderStoreStatusReady || emptyState.Recovery != nil ||
		emptyState.Protection != nil || len(emptyState.Providers) != 0 {
		t.Fatalf("empty startup state = %#v", emptyState)
	}
}

func TestProviderReadOnlyProtectionResetAndFileWhitelist(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	dataDir := t.TempDir()
	primaryPath := filepath.Join(dataDir, "providers.json")
	backupPath := filepath.Join(dataDir, "providers.json.bak")
	primaryBytes := []byte(`{"schema_version": 1, "providers": [{"id":"broken"`)
	backupBytes := []byte(`not-json`)
	noErr(t, os.WriteFile(primaryPath, primaryBytes, 0o600))
	noErr(t, os.WriteFile(backupPath, backupBytes, 0o600))
	service := newTestService(t, nil, dataDir)

	state, err := service.GetProvidersState(ctx)
	noErr(t, err)
	if state.Status != generation.ProviderStoreStatusReadOnlyProtected || len(state.Providers) != 0 || state.Recovery != nil {
		t.Fatalf("protected state = %#v", state)
	}
	protection := state.Protection
	if protection == nil || protection.ConfigPath != primaryPath || protection.BackupPath != backupPath || len(protection.Files) != 2 {
		t.Fatalf("protection = %#v", protection)
	}
	filesByTarget := map[string]generation.ProviderProtectionFile{}
	for _, file := range protection.Files {
		filesByTarget[file.Target] = file
		if file.FileID == "" || !file.Exists || file.ParseError == "" || file.Path == "" {
			t.Fatalf("protection file incomplete: %#v", file)
		}
	}
	if filesByTarget["primary"].Path != primaryPath || filesByTarget["backup"].Path != backupPath {
		t.Fatalf("protection files = %#v", protection.Files)
	}
	afterPrimary, _ := os.ReadFile(primaryPath)
	afterBackup, _ := os.ReadFile(backupPath)
	if string(afterPrimary) != string(primaryBytes) || string(afterBackup) != string(backupBytes) {
		t.Fatal("protected files were modified")
	}

	checkProtectedErr := func(name string, err error) {
		t.Helper()
		if !errors.Is(err, generation.ErrProviderStoreProtected) {
			t.Fatalf("%s err = %v, want ErrProviderStoreProtected", name, err)
		}
		if appErr := appErrorCode(t, err); appErr.Code != "provider_store_protected" {
			t.Fatalf("%s code = %q", name, appErr.Code)
		}
	}
	_, err = service.CreateProvider(ctx, generation.CreateProviderInput{Name: "x", PresetID: "minimax", SiteID: "cn"})
	checkProtectedErr("create", err)
	_, err = service.UpdateProvider(ctx, generation.UpdateProviderInput{ID: "missing", Name: "x", SiteID: "cn", APIKeyMode: generation.UpdateAPIKeyModeKeep})
	checkProtectedErr("update", err)
	checkProtectedErr("delete", service.DeleteProvider(ctx, "missing"))
	_, err = service.PingProvider(ctx, generation.PingProviderInput{PresetID: "minimax", SiteID: "cn", APIKeyMode: generation.DraftAPIKeyModeInline})
	checkProtectedErr("ping", err)
	_, err = service.DiscoverProviderModels(ctx, generation.DiscoverProviderModelsInput{PresetID: "minimax", SiteID: "cn", APIKeyMode: generation.DraftAPIKeyModeInline})
	checkProtectedErr("discover", err)
	_, _, err = service.SubmitTask(ctx, generation.TaskSubmission{})
	checkProtectedErr("submit task", err)

	// 文件白名单与符号链接拒绝
	if path, err := service.ResolveConfigFileTarget(generation.ProviderConfigFileTarget{Kind: "primary"}); err != nil || path != primaryPath {
		t.Fatalf("resolve primary = %q, %v", path, err)
	}
	if path, err := service.ResolveConfigFileTarget(generation.ProviderConfigFileTarget{Kind: "backup"}); err != nil || path != backupPath {
		t.Fatalf("resolve backup = %q, %v", path, err)
	}
	for _, target := range []generation.ProviderConfigFileTarget{
		{Kind: "corrupt", FileID: "unregistered"},
		{Kind: "corrupt"},
		{Kind: "other"},
	} {
		if _, err := service.ResolveConfigFileTarget(target); !errors.Is(err, generation.ErrProviderConfigFileForbidden) {
			t.Fatalf("resolve %#v err = %v", target, err)
		}
	}
	symlinkTarget := filepath.Join(t.TempDir(), "real-providers.json")
	noErr(t, os.WriteFile(symlinkTarget, primaryBytes, 0o600))
	noErr(t, os.Remove(backupPath))
	noErr(t, os.Symlink(symlinkTarget, backupPath))
	if _, err := service.ResolveConfigFileTarget(generation.ProviderConfigFileTarget{Kind: "backup"}); !errors.Is(err, generation.ErrProviderConfigFileForbidden) {
		t.Fatalf("symlink backup err = %v", err)
	}
	noErr(t, os.Remove(backupPath))
	noErr(t, os.WriteFile(backupPath, backupBytes, 0o600))

	// 外部修复后 ReloadProviders 退出保护态
	validConfig := []byte("{\n  \"schema_version\": 1,\n  \"providers\": []\n}\n")
	noErr(t, os.WriteFile(primaryPath, validConfig, 0o600))
	reloadedState, err := service.ReloadProviders(ctx)
	noErr(t, err)
	if reloadedState.Status != generation.ProviderStoreStatusReady || reloadedState.Protection != nil ||
		reloadedState.Recovery != nil || len(reloadedState.Providers) != 0 {
		t.Fatalf("reloaded state = %#v", reloadedState)
	}

	// 双损坏后 ResetProvidersConfig 留档并写入空白配置
	noErr(t, os.WriteFile(primaryPath, []byte(`{"schema_version": 1,`), 0o600))
	noErr(t, os.WriteFile(backupPath, []byte(`also-broken`), 0o600))
	noErr(t, service.LoadProviders())
	reset, err := service.ResetProvidersConfig(ctx)
	noErr(t, err)
	if len(reset.Backups) != 2 || reset.State.Status != generation.ProviderStoreStatusReady ||
		len(reset.State.Providers) != 0 || reset.State.Protection != nil {
		t.Fatalf("reset result = %#v", reset)
	}
	seenPrimaryArchive, seenBackupArchive := false, false
	for _, backup := range reset.Backups {
		if backup.FileID == "" {
			t.Fatal("backup file id empty")
		}
		base := filepath.Base(backup.Path)
		if strings.HasPrefix(base, "providers.json.corrupt.") {
			seenPrimaryArchive = true
			content, err := os.ReadFile(backup.Path)
			if err != nil || string(content) != `{"schema_version": 1,` {
				t.Fatalf("primary archive = %q, %v", content, err)
			}
		}
		if strings.HasPrefix(base, "providers.json.bak.corrupt.") {
			seenBackupArchive = true
			content, err := os.ReadFile(backup.Path)
			if err != nil || string(content) != "also-broken" {
				t.Fatalf("backup archive = %q, %v", content, err)
			}
		}
		if _, err := service.ResolveConfigFileTarget(generation.ProviderConfigFileTarget{Kind: "corrupt", FileID: backup.FileID}); err != nil {
			t.Fatalf("reset archive %s not resolvable: %v", backup.FileID, err)
		}
	}
	if !seenPrimaryArchive || !seenBackupArchive {
		t.Fatalf("reset archives = %#v", reset.Backups)
	}
	if _, err := os.Stat(backupPath); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("backup still exists after reset: %v", err)
	}
	clean, err := os.ReadFile(primaryPath)
	if err != nil {
		t.Fatal(err)
	}
	var cleanConfig generation.ProviderConfigFile
	noErr(t, json.Unmarshal(clean, &cleanConfig))
	if cleanConfig.SchemaVersion != 1 || len(cleanConfig.Providers) != 0 {
		t.Fatalf("clean config = %s", clean)
	}
	state, err = service.GetProvidersState(ctx)
	noErr(t, err)
	if state.Status != generation.ProviderStoreStatusReady || state.Protection != nil {
		t.Fatalf("state after reset = %#v", state)
	}
	mustCreateProvider(t, service, generation.CreateProviderInput{Name: "重置后", PresetID: "minimax", SiteID: "cn"})
}

func TestProviderTaskLockScopeAndAPIKeyModes(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	store := newTaskStore(t)
	changes := testkit.NewChanges(t)
	rec := testkit.NewChangeRecorder(t, changes)
	service := newRegisteredService(t, store, changes, t.TempDir())
	summary := mustCreateProvider(t, service, generation.CreateProviderInput{
		Name: "锁定账号", PresetID: "minimax", SiteID: "cn", APIKey: "aaaa000011112222",
		Models: []generation.ProviderModelInput{
			{ModelID: "MiniMax-H3", NodeKind: generation.NodeKindVideo, Source: generation.ModelSourceBuiltin, Enabled: true},
		},
	})
	rec.Reset()
	insertTask(t, store, "task-lock", summary.ID, "running")
	lockedSummary := mustProviderSummary(t, service, summary.ID)
	if lockedSummary.ActiveTaskCount != 1 {
		t.Fatalf("active_task_count = %d", lockedSummary.ActiveTaskCount)
	}
	// 放行改名、改/清 Key 与模型增删
	renamed := mustUpdateProvider(t, service, generation.UpdateProviderInput{
		ID: summary.ID, Name: "锁定账号改名", SiteID: "cn", APIKeyMode: generation.UpdateAPIKeyModeReplace,
		APIKey: "lock-new-key-123456",
		Models: []generation.ProviderModelInput{
			{ModelID: "MiniMax-H3-Image", NodeKind: generation.NodeKindImage, Source: generation.ModelSourceBuiltin, Enabled: true},
		},
	})
	if renamed.Name != "锁定账号改名" || renamed.APIKeyMasked == summary.APIKeyMasked || renamed.ActiveTaskCount != 1 {
		t.Fatalf("rename/rekey while locked = %#v", renamed)
	}
	h3After, _ := findModelView(renamed, "MiniMax-H3")
	imageAfter, _ := findModelView(renamed, "MiniMax-H3-Image")
	if h3After.Enabled || !imageAfter.Enabled {
		t.Fatalf("model changes while locked rejected: h3=%v image=%v", h3After.Enabled, imageAfter.Enabled)
	}
	for _, tc := range []struct {
		name string
		in   generation.UpdateProviderInput
	}{
		{"site change", generation.UpdateProviderInput{ID: summary.ID, Name: renamed.Name, SiteID: "intl", APIKeyMode: generation.UpdateAPIKeyModeKeep, Models: modelInputsFromSummary(renamed)}},
		{"base url change", generation.UpdateProviderInput{ID: summary.ID, Name: renamed.Name, SiteID: "", BaseURL: "https://override.example.com", APIKeyMode: generation.UpdateAPIKeyModeKeep, Models: modelInputsFromSummary(renamed)}},
	} {
		_, err := service.UpdateProvider(ctx, tc.in)
		if !errors.Is(err, generation.ErrProviderLocked) || appErrorCode(t, err).Code != "provider_locked" {
			t.Fatalf("%s err = %v", tc.name, err)
		}
	}
	cleared := mustUpdateProvider(t, service, generation.UpdateProviderInput{
		ID: summary.ID, Name: renamed.Name, SiteID: "cn", APIKeyMode: generation.UpdateAPIKeyModeClear,
		Models: modelInputsFromSummary(renamed),
	})
	if cleared.HasAPIKey {
		t.Fatalf("clear key while locked rejected: %#v", cleared)
	}
	err := service.DeleteProvider(ctx, summary.ID)
	if !errors.Is(err, generation.ErrProviderLocked) || appErrorCode(t, err).Code != "provider_locked_delete" {
		t.Fatalf("delete while locked err = %v", err)
	}
	// 终态释放
	mustExec(t, store, sqlite.Statement{SQL: "UPDATE generation_tasks SET status='succeeded' WHERE id='task-lock'"})
	noErr(t, service.DeleteProvider(ctx, summary.ID))
	state, err := service.GetProvidersState(ctx)
	noErr(t, err)
	if len(state.Providers) != 0 {
		t.Fatalf("providers after delete = %#v", state.Providers)
	}
	wantKinds := []string{"updated", "updated", "deleted"}
	events := rec.Snapshot()
	if len(events) < 3 {
		t.Fatalf("provider events = %#v", events)
	}
	for index, wantKind := range wantKinds {
		if events[index].Resource != platform.ProviderResource || events[index].ID != summary.ID || events[index].Kind != wantKind {
			t.Fatalf("event[%d] = %#v, want %s", index, events[index], wantKind)
		}
	}
}

func TestProviderRegistryCatalogAndUnwiredTaskSubmission(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	unloadedDir := t.TempDir()
	unloaded := generation.New(nil, nil, unloadedDir)
	if _, err := os.Stat(filepath.Join(unloadedDir, "providers.json")); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("generation.New touched providers.json: %v", err)
	}
	if _, ok := unloaded.Registry().Preset("minimax"); ok {
		t.Fatal("registry should be empty before registration")
	}

	service := newTestService(t, nil, unloadedDir)
	catalog := service.RegistryCatalog()
	if len(catalog.Presets) != 1 || catalog.Presets[0].ID != "minimax" || catalog.Presets[0].Name != "MiniMax" ||
		catalog.Presets[0].DefaultSiteID != "cn" || len(catalog.Presets[0].Sites) != 2 ||
		!slices.Equal(catalog.Presets[0].SupportedNodeKinds, []string{"video", "image", "audio", "text"}) ||
		catalog.Presets[0].SupportsDiscovery || len(catalog.Presets[0].BuiltinModels) != 22 {
		t.Fatalf("preset catalog = %#v", catalog.Presets)
	}
	var h3Info, m3Info *generation.PresetBuiltinModelInfo
	for index := range catalog.Presets[0].BuiltinModels {
		model := &catalog.Presets[0].BuiltinModels[index]
		switch model.ModelID {
		case "MiniMax-H3":
			h3Info = model
		case "MiniMax-M3":
			m3Info = model
		}
	}
	wantH3Binding := generation.ModelBinding("minimax", "MiniMax-H3").String()
	if h3Info == nil || h3Info.Binding != wantH3Binding || h3Info.BindingDisplayName != "MiniMax Video V2" ||
		h3Info.NodeKind != "video" || h3Info.CanConfigure || h3Info.Text != nil {
		t.Fatalf("H3 builtin info = %#v", h3Info)
	}
	if m3Info == nil || m3Info.Binding != "llm/openai_chat" || m3Info.BindingDisplayName != "OpenAI Chat" ||
		m3Info.NodeKind != "text" || !m3Info.CanConfigure || m3Info.Text == nil ||
		m3Info.Text.SameAs != "MiniMax-M3" || m3Info.Text.Baseline == nil {
		t.Fatalf("M3 builtin info = %#v", m3Info)
	}
	if len(catalog.BuiltinMediaModels) != 20 || len(catalog.MediaProtocols) != 6 || len(catalog.LLMProtocols) != 4 {
		t.Fatalf("catalog sizes = %d/%d/%d", len(catalog.BuiltinMediaModels), len(catalog.MediaProtocols), len(catalog.LLMProtocols))
	}
	builtinH3 := catalog.BuiltinMediaModels[0]
	if builtinH3.Binding != wantH3Binding || builtinH3.ModelID != "MiniMax-H3" ||
		builtinH3.NodeKind != "video" || builtinH3.ProtocolBinding != generation.ProtocolBinding("minimax", "video-v2").String() ||
		builtinH3.ProtocolName != "MiniMax Video V2" {
		t.Fatalf("builtin model info = %#v", builtinH3)
	}
	foundVideoV2 := false
	for _, protocol := range catalog.MediaProtocols {
		if protocol.Binding == generation.ProtocolBinding("minimax", "video-v2").String() &&
			protocol.DisplayName == "MiniMax Video V2" && protocol.NodeKind == "video" {
			foundVideoV2 = true
		}
	}
	if !foundVideoV2 {
		t.Fatalf("protocol info = %#v", catalog.MediaProtocols)
	}
	if catalog.LLMProtocols[0].Binding != "llm/openai_chat" || catalog.LLMProtocols[0].DisplayName != "OpenAI Chat" {
		t.Fatalf("llm info = %#v", catalog.LLMProtocols[0])
	}

	store := newTaskStore(t)
	changes := testkit.NewChanges(t)
	engineService := newRegisteredService(t, store, changes, t.TempDir())
	fake := testkit.NewMiniMaxFakeServer(t)
	provider := mustCreateProvider(t, engineService, generation.CreateProviderInput{
		Name: "未接线账号", PresetID: "minimax", BaseURL: fake.URL(),
		Models: []generation.ProviderModelInput{
			{ModelID: "MiniMax-H3", NodeKind: generation.NodeKindVideo, Source: generation.ModelSourceBuiltin, Enabled: true},
		},
	})
	noErr(t, engineService.Start(ctx, generation.EngineOptions{
		GlobalSlotLimit: 1, PerProviderSlotLimit: 1,
	}))
	t.Cleanup(func() { _ = engineService.Close() })
	summary, commit, err := engineService.SubmitTask(ctx, generation.TaskSubmission{
		ProjectID: "project", NodeID: "node", NodeKind: generation.NodeKindVideo,
		ProviderID: provider.ID, ModelID: "MiniMax-H3", InputMode: "text-to-video",
		Prompt: asset.ArchivedPromptTokensFromText("未接线提交"),
	})
	noErr(t, err)
	if summary.Status != generation.TaskStatusPending || summary.CancelCapability != generation.CancelCapabilityQueuedOnly {
		t.Fatalf("submitted summary = %#v", summary)
	}
	commit()
	testkit.Eventually(t, 3*time.Second, "task accepted by media engine", func() bool {
		cur, err := engineService.GetTask(ctx, summary.ID)
		return err == nil && cur.Status == generation.TaskStatusQueued &&
			cur.SubmitEvidence == generation.SubmitEvidenceAccepted && cur.RemoteTaskID != ""
	})
}

func TestProviderCacheLifecycleIntegration(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	dataDir := t.TempDir()
	writeProvidersFixture(t, dataDir, []generation.Provider{
		{
			ID: "prov-a", Name: "账号 A", BaseURL: "https://a.example.com/v1", APIKey: "key-a",
			Models: []generation.ModelEntry{{
				ModelID: "a-remote", NodeKind: generation.NodeKindVideo, Source: generation.ModelSourceRemote,
				Enabled: true, Binding: "protocol/minimax/video-v2",
			}},
		},
		{
			ID: "prov-b", Name: "账号 B", BaseURL: "https://b.example.com/v1", APIKey: "key-b",
			Models: []generation.ModelEntry{{
				ModelID: "b-remote", NodeKind: generation.NodeKindVideo, Source: generation.ModelSourceRemote,
				Enabled: true, Binding: "protocol/minimax/video-v2",
			}},
		},
	})
	cachePath := filepath.Join(dataDir, "provider_cache.json")
	writeProviderCacheFixture(t, dataDir,
		map[string]any{
			"prov-a": discoveryEntryFixture("https://a.example.com/v1", "key-a", true, []generation.DiscoveredModel{
				{ModelID: "a-remote", DisplayName: "A Remote", NodeKind: generation.NodeKindVideo, Binding: "protocol/minimax/video-v2"},
				{ModelID: "a-extra", DisplayName: "A Extra", NodeKind: generation.NodeKindVideo, Binding: "protocol/minimax/video-v2"},
			}),
			"prov-b": discoveryEntryFixture("https://b.example.com/v1", "key-b", true, []generation.DiscoveredModel{
				{ModelID: "b-remote", DisplayName: "B Remote", NodeKind: generation.NodeKindVideo, Binding: "protocol/minimax/video-v2"},
			}),
		},
		map[string]any{
			"prov-a\x00a-remote\x00voice_id": optionsEntryFixture("https://a.example.com/v1", "key-a"),
			"prov-b\x00b-remote\x00voice_id": optionsEntryFixture("https://b.example.com/v1", "key-b"),
		},
	)
	service := newTestService(t, nil, dataDir)
	summaryA := mustProviderSummary(t, service, "prov-a")
	if _, ok := findModelView(summaryA, "a-extra"); !ok {
		t.Fatalf("cache discovery not reflected in view = %#v", summaryA.Models)
	}

	// 仅改名不改变连接指纹，不得清理缓存
	summaryA = mustUpdateProvider(t, service, generation.UpdateProviderInput{
		ID: "prov-a", Name: "账号 A 改名", SiteID: "", BaseURL: "https://a.example.com/v1",
		APIKeyMode: generation.UpdateAPIKeyModeKeep,
		Models: []generation.ProviderModelInput{{
			ModelID: "a-remote", NodeKind: generation.NodeKindVideo, Source: generation.ModelSourceRemote,
			Enabled: true, Binding: "protocol/minimax/video-v2",
		}},
	})
	raw, err := os.ReadFile(cachePath)
	noErr(t, err)
	var doc struct {
		Discovery map[string]any `json:"discovery"`
		Options   map[string]any `json:"options"`
	}
	noErr(t, json.Unmarshal(raw, &doc))
	if _, ok := doc.Discovery["prov-a"]; !ok || len(doc.Discovery) != 2 || len(doc.Options) != 2 {
		t.Fatalf("cache purged on name-only update: %#v", doc)
	}

	// 连接指纹变化仅清理该供应商双分区，其他供应商动态选项保留
	summaryA = mustUpdateProvider(t, service, generation.UpdateProviderInput{
		ID: "prov-a", Name: "账号 A 改名", SiteID: "", BaseURL: "https://a.example.com/v1",
		APIKeyMode: generation.UpdateAPIKeyModeReplace, APIKey: "key-a-rotated",
		Models: []generation.ProviderModelInput{{
			ModelID: "a-remote", NodeKind: generation.NodeKindVideo, Source: generation.ModelSourceRemote,
			Enabled: true, Binding: "protocol/minimax/video-v2",
		}},
	})
	if _, ok := findModelView(summaryA, "a-extra"); ok {
		t.Fatalf("stale discovery leaked after key rotation = %#v", summaryA.Models)
	}
	raw, err = os.ReadFile(cachePath)
	noErr(t, err)
	doc = struct {
		Discovery map[string]any `json:"discovery"`
		Options   map[string]any `json:"options"`
	}{}
	noErr(t, json.Unmarshal(raw, &doc))
	if _, ok := doc.Discovery["prov-a"]; ok || len(doc.Discovery) != 1 {
		t.Fatalf("rotated provider discovery not purged: %#v", doc.Discovery)
	}
	if _, ok := doc.Discovery["prov-b"]; !ok {
		t.Fatalf("unrelated provider discovery dropped: %#v", doc.Discovery)
	}
	if _, ok := doc.Options["prov-a\x00a-remote\x00voice_id"]; ok {
		t.Fatalf("rotated provider options not purged: %#v", doc.Options)
	}
	if _, ok := doc.Options["prov-b\x00b-remote\x00voice_id"]; !ok {
		t.Fatalf("unrelated provider options dropped: %#v", doc.Options)
	}

	noErr(t, service.DeleteProvider(ctx, "prov-b"))
	raw, err = os.ReadFile(cachePath)
	noErr(t, err)
	doc = struct {
		Discovery map[string]any `json:"discovery"`
		Options   map[string]any `json:"options"`
	}{}
	noErr(t, json.Unmarshal(raw, &doc))
	if len(doc.Discovery) != 0 || len(doc.Options) != 0 {
		t.Fatalf("deleted provider cache not purged: %#v", doc)
	}

	// 缓存文件损坏绝不触发主配置保护态，后续写入静默重建
	noErr(t, os.WriteFile(cachePath, []byte("{corrupt-cache"), 0o600))
	state, err := service.ReloadProviders(ctx)
	noErr(t, err)
	if state.Status != generation.ProviderStoreStatusReady || state.Protection != nil || len(state.Providers) != 1 {
		t.Fatalf("corrupt cache affected provider state = %#v", state)
	}
	mustUpdateProvider(t, service, generation.UpdateProviderInput{
		ID: "prov-a", Name: "账号 A 改名", SiteID: "", BaseURL: "https://a.example.com/v1",
		APIKeyMode: generation.UpdateAPIKeyModeReplace, APIKey: "key-a-another",
		Models: []generation.ProviderModelInput{{
			ModelID: "a-remote", NodeKind: generation.NodeKindVideo, Source: generation.ModelSourceRemote,
			Enabled: true, Binding: "protocol/minimax/video-v2",
		}},
	})
	raw, err = os.ReadFile(cachePath)
	noErr(t, err)
	var rebuilt struct {
		SchemaVersion int            `json:"schema_version"`
		Discovery     map[string]any `json:"discovery"`
		Options       map[string]any `json:"options"`
	}
	noErr(t, json.Unmarshal(raw, &rebuilt))
	if rebuilt.SchemaVersion != 1 || len(rebuilt.Discovery) != 0 || len(rebuilt.Options) != 0 {
		t.Fatalf("rebuilt cache = %#v raw=%s", rebuilt, raw)
	}

	resetDir := t.TempDir()
	writeProviderCacheFixture(t, resetDir, map[string]any{"prov-x": discoveryEntryFixture("https://x.example.com", "k", true, nil)}, nil)
	noErr(t, os.WriteFile(filepath.Join(resetDir, "providers.json"), []byte("{broken"), 0o600))
	noErr(t, os.WriteFile(filepath.Join(resetDir, "providers.json.bak"), []byte("{broken-bak"), 0o600))
	resetService := newTestService(t, nil, resetDir)
	reset, err := resetService.ResetProvidersConfig(ctx)
	noErr(t, err)
	if reset.State.Status != generation.ProviderStoreStatusReady {
		t.Fatalf("reset state = %#v", reset.State)
	}
	resetRaw, err := os.ReadFile(filepath.Join(resetDir, "provider_cache.json"))
	noErr(t, err)
	var resetCache struct {
		SchemaVersion int            `json:"schema_version"`
		Discovery     map[string]any `json:"discovery"`
		Options       map[string]any `json:"options"`
	}
	noErr(t, json.Unmarshal(resetRaw, &resetCache))
	if resetCache.SchemaVersion != 1 || len(resetCache.Discovery) != 0 || len(resetCache.Options) != 0 {
		t.Fatalf("reset cache = %#v", resetCache)
	}
}
