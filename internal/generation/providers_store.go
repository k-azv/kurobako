package generation

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io/fs"
	"os"
	"path/filepath"
	"strings"
	"time"
)

const (
	providerPrimaryFile   = "providers.json"
	providerBackupFile    = "providers.json.bak"
	providerCacheFileName = "provider_cache.json"
)

type providerFileState struct {
	exists    bool
	raw       []byte
	providers []*Provider
	parseErr  string
}

func encodeProviderConfig(providers []*Provider) ([]byte, error) {
	payload := ProviderConfigFile{
		SchemaVersion: ProviderConfigSchemaVersion,
		Providers:     make([]Provider, 0, len(providers)),
	}
	for _, provider := range providers {
		payload.Providers = append(payload.Providers, cloneProvider(*provider))
	}
	encoded, err := json.MarshalIndent(payload, "", "  ")
	if err != nil {
		return nil, err
	}
	return append(encoded, '\n'), nil
}

func validModelSource(source ModelSource) bool {
	return source == ModelSourceBuiltin || source == ModelSourceRemote || source == ModelSourceManual
}

func validateModelEntryStructure(entry ModelEntry) (ModelEntry, error) {
	entry.ModelID = strings.TrimSpace(entry.ModelID)
	if entry.ModelID == "" {
		return ModelEntry{}, errors.New("empty model_id")
	}
	if !validNodeKind(entry.NodeKind) {
		return ModelEntry{}, errors.New("invalid node_kind")
	}
	if !validModelSource(entry.Source) {
		return ModelEntry{}, errors.New("invalid model source")
	}
	entry.Alias = strings.TrimSpace(entry.Alias)
	entry.TextOverrides = cloneTextOverrides(entry.TextOverrides)
	if entry.TextOverrides != nil {
		if entry.NodeKind != NodeKindText {
			return ModelEntry{}, errors.New("text_overrides on non-text model")
		}
		if entry.TextOverrides.MaxOutputTokens != nil && *entry.TextOverrides.MaxOutputTokens <= 0 {
			return ModelEntry{}, errors.New("invalid max_output_tokens override")
		}
		if entry.TextOverrides.ReasoningEfforts != nil {
			normalized, err := normalizeReasoningEffortsOverride(entry.TextOverrides.ReasoningEfforts)
			if err != nil {
				return ModelEntry{}, err
			}
			entry.TextOverrides.ReasoningEfforts = normalized
		}
	}
	return entry, nil
}

func (service *Service) decodeProviderConfig(raw []byte) ([]*Provider, error) {
	decoded := ProviderConfigFile{}
	if err := json.Unmarshal(raw, &decoded); err != nil {
		return nil, fmt.Errorf("invalid JSON: %w", err)
	}
	if decoded.SchemaVersion != ProviderConfigSchemaVersion {
		return nil, fmt.Errorf("unsupported schema_version %d", decoded.SchemaVersion)
	}
	providers := make([]*Provider, 0, len(decoded.Providers))
	seenIDs := map[string]bool{}
	seenNames := map[string]bool{}
	for index := range decoded.Providers {
		provider := cloneProvider(decoded.Providers[index])
		if provider.ID == "" || strings.TrimSpace(provider.ID) != provider.ID || seenIDs[provider.ID] {
			return nil, fmt.Errorf("provider[%d]: invalid or duplicate id", index)
		}
		provider.Name = strings.TrimSpace(provider.Name)
		if provider.Name == "" || seenNames[provider.Name] {
			return nil, fmt.Errorf("provider[%d]: empty or duplicate name", index)
		}
		seenIDs[provider.ID] = true
		seenNames[provider.Name] = true
		presetID := strings.TrimSpace(provider.PresetID)
		siteID, baseURL, err := service.resolveProviderConnectionLocked(presetID, provider.SiteID, provider.BaseURL)
		if err != nil {
			return nil, fmt.Errorf("provider[%d]: invalid connection configuration (%v)", index, err)
		}
		provider.PresetID = presetID
		provider.SiteID = siteID
		provider.BaseURL = baseURL
		seenModels := map[string]bool{}
		models := make([]ModelEntry, 0, len(provider.Models))
		for modelIndex := range provider.Models {
			entry, err := validateModelEntryStructure(provider.Models[modelIndex])
			if err != nil {
				return nil, fmt.Errorf("provider[%d] model[%d]: %v", index, modelIndex, err)
			}
			if seenModels[entry.ModelID] {
				return nil, fmt.Errorf("provider[%d]: duplicate model_id %q", index, entry.ModelID)
			}
			seenModels[entry.ModelID] = true
			models = append(models, entry)
		}
		provider.Models = models
		providers = append(providers, &provider)
	}
	return providers, nil
}

func (service *Service) readProviderConfigFile(name string) providerFileState {
	path := filepath.Join(service.dataDir, name)
	raw, err := os.ReadFile(path)
	if err != nil {
		if errors.Is(err, fs.ErrNotExist) {
			return providerFileState{}
		}
		exists := true
		if _, statErr := os.Lstat(path); statErr != nil && errors.Is(statErr, fs.ErrNotExist) {
			exists = false
		}
		return providerFileState{exists: exists, parseErr: "read failed: " + err.Error()}
	}
	providers, decodeErr := service.decodeProviderConfig(raw)
	if decodeErr != nil {
		return providerFileState{exists: true, raw: raw, parseErr: decodeErr.Error()}
	}
	return providerFileState{exists: true, raw: raw, providers: providers}
}

// LoadProviders 在 Registry Freeze 后读取权威配置；损坏时按 .bak 自愈或进入只读保护态
func (service *Service) LoadProviders() error {
	if service == nil {
		return nil
	}
	service.mu.Lock()
	defer service.mu.Unlock()
	return service.loadProvidersLocked()
}

func (service *Service) loadProvidersLocked() error {
	if service.cache != nil {
		service.cache.Load()
	}
	if service.dataDir == "" {
		service.providers = []*Provider{}
		service.storeStatus = ProviderStoreStatusReady
		service.recovery = nil
		service.protection = nil
		return nil
	}
	primary := service.readProviderConfigFile(providerPrimaryFile)
	if primary.parseErr == "" && primary.exists {
		service.providers = primary.providers
		if service.providers == nil {
			service.providers = []*Provider{}
		}
		service.storeStatus = ProviderStoreStatusReady
		service.recovery = nil
		service.protection = nil
		return nil
	}
	backup := service.readProviderConfigFile(providerBackupFile)
	if primary.parseErr == "" && !primary.exists && !backup.exists {
		service.providers = []*Provider{}
		service.storeStatus = ProviderStoreStatusReady
		service.recovery = nil
		service.protection = nil
		return nil
	}
	if backup.exists && backup.parseErr == "" {
		if err := service.recoverFromBackupLocked(primary, backup); err == nil {
			return nil
		}
	}
	service.enterProtectionLocked(primary, backup)
	return nil
}

func (service *Service) recoverFromBackupLocked(primary, backup providerFileState) error {
	primaryPath := filepath.Join(service.dataDir, providerPrimaryFile)
	archiveName := ""
	if primary.exists {
		corruptBytes, err := os.ReadFile(primaryPath)
		if err != nil {
			return err
		}
		archiveName, err = service.writeCorruptArchiveLocked("providers.json.corrupt", corruptBytes)
		if err != nil {
			return err
		}
	}
	if err := writeFileAtomic(service.dataDir, providerPrimaryFile, backup.raw); err != nil {
		return err
	}
	notice := &ProviderRecoveryNotice{
		EventID:     newUUID(),
		RecoveredAt: time.Now().UnixMilli(),
	}
	if archiveName != "" {
		fileID := service.registerFileLocked(archiveName)
		notice.CorruptBackupPath = filepath.Join(service.dataDir, archiveName)
		notice.CorruptFileID = fileID
	}
	service.providers = backup.providers
	if service.providers == nil {
		service.providers = []*Provider{}
	}
	service.storeStatus = ProviderStoreStatusRecoveredFromBackup
	service.recovery = notice
	service.protection = nil
	return nil
}

func (service *Service) enterProtectionLocked(primary, backup providerFileState) {
	primaryPath := filepath.Join(service.dataDir, providerPrimaryFile)
	backupPath := filepath.Join(service.dataDir, providerBackupFile)
	primaryErr := primary.parseErr
	if primaryErr == "" && !primary.exists {
		primaryErr = "file not found"
	}
	backupErr := backup.parseErr
	if backupErr == "" && !backup.exists {
		backupErr = "file not found"
	}
	primaryFileID := service.registerFileLocked(providerPrimaryFile)
	backupFileID := service.registerFileLocked(providerBackupFile)
	service.providers = []*Provider{}
	service.storeStatus = ProviderStoreStatusReadOnlyProtected
	service.recovery = nil
	service.protection = &ProviderProtectionInfo{
		ConfigPath: primaryPath,
		BackupPath: backupPath,
		Files: []ProviderProtectionFile{
			{FileID: primaryFileID, Target: "primary", Path: primaryPath, Exists: primary.exists, ParseError: primaryErr},
			{FileID: backupFileID, Target: "backup", Path: backupPath, Exists: backup.exists, ParseError: backupErr},
		},
	}
}

func (service *Service) registerFileLocked(baseName string) string {
	fileID := rand.Text()
	service.registered[fileID] = baseName
	return fileID
}

func randomSuffix() string {
	var buffer [4]byte
	if _, err := rand.Read(buffer[:]); err != nil {
		return fmt.Sprintf("%d", time.Now().UnixNano()&0xffff)
	}
	return hex.EncodeToString(buffer[:])
}

func (service *Service) writeCorruptArchiveLocked(prefix string, content []byte) (string, error) {
	timestamp := time.Now().UTC().Format("20060102T150405.000Z")
	base := prefix + "." + timestamp
	candidate := base
	for attempt := 0; ; attempt++ {
		_, err := os.Lstat(filepath.Join(service.dataDir, candidate))
		if errors.Is(err, fs.ErrNotExist) {
			break
		}
		if err != nil {
			return "", err
		}
		candidate = base + "-" + randomSuffix()
		if attempt > 32 {
			return "", fmt.Errorf("generation: unable to allocate corrupt archive name")
		}
	}
	if err := writeFileAtomic(service.dataDir, candidate, content); err != nil {
		return "", err
	}
	return candidate, nil
}

func newUUID() string {
	var bytes [16]byte
	if _, err := rand.Read(bytes[:]); err != nil {
		return fmt.Sprintf("%d", time.Now().UnixNano())
	}
	bytes[6] = (bytes[6] & 0x0f) | 0x40
	bytes[8] = (bytes[8] & 0x3f) | 0x80
	return fmt.Sprintf("%x-%x-%x-%x-%x", bytes[0:4], bytes[4:6], bytes[6:8], bytes[8:10], bytes[10:16])
}

func providerIDSet(providers []*Provider) map[string]struct{} {
	ids := make(map[string]struct{}, len(providers))
	for _, provider := range providers {
		if provider != nil && provider.ID != "" {
			ids[provider.ID] = struct{}{}
		}
	}
	return ids
}

func providerIDSetsDiffer(before, after map[string]struct{}) bool {
	if len(before) != len(after) {
		return true
	}
	for id := range before {
		if _, ok := after[id]; !ok {
			return true
		}
	}
	return false
}

func (service *Service) markProviderRescanComplete() {
	service.mu.Lock()
	service.providerRescanPending = false
	service.mu.Unlock()
}

func (service *Service) ReloadProviders(ctx context.Context) (ProvidersState, error) {
	service.mu.Lock()
	wasProtected := service.isReadOnlyProtectedLocked()
	beforeIDs := providerIDSet(service.providers)
	pending := service.providerRescanPending
	err := service.loadProvidersLocked()
	status := service.storeStatus
	afterIDs := providerIDSet(service.providers)
	needsRescan := err == nil && status != ProviderStoreStatusReadOnlyProtected &&
		(wasProtected || pending || status == ProviderStoreStatusRecoveredFromBackup ||
			providerIDSetsDiffer(beforeIDs, afterIDs))
	if needsRescan {
		service.providerRescanPending = true
	}
	service.mu.Unlock()
	if err != nil {
		return ProvidersState{}, err
	}
	if service.tasks != nil {
		if needsRescan {
			if recErr := service.tasks.reconcileProvidersRecovered(ctx); recErr != nil {
				return ProvidersState{}, recErr
			}
			service.markProviderRescanComplete()
		}
		service.tasks.WakeDispatch()
	}
	state, err := service.GetProvidersState(ctx)
	if err != nil {
		return ProvidersState{}, err
	}
	if status != ProviderStoreStatusReadOnlyProtected {
		service.publishProvider("", "reloaded")
	}
	return state, nil
}

func (service *Service) ResetProvidersConfig(ctx context.Context) (ResetProvidersResult, error) {
	var (
		result       ResetProvidersResult
		wasProtected bool
		beforeIDs    map[string]struct{}
		needsRescan  bool
	)
	err := service.withWrite(ctx, func(writeCtx context.Context) error {
		service.mu.Lock()
		defer service.mu.Unlock()
		wasProtected = service.isReadOnlyProtectedLocked()
		beforeIDs = providerIDSet(service.providers)
		pending := service.providerRescanPending
		var resetErr error
		result, resetErr = service.resetProvidersConfigLocked()
		if resetErr != nil {
			return resetErr
		}
		if !service.isReadOnlyProtectedLocked() &&
			(wasProtected || pending || providerIDSetsDiffer(beforeIDs, providerIDSet(service.providers))) {
			service.providerRescanPending = true
			needsRescan = true
		}
		return nil
	})
	if err != nil {
		return ResetProvidersResult{}, err
	}
	if service.tasks != nil {
		if needsRescan {
			if recErr := service.tasks.reconcileProvidersRecovered(ctx); recErr != nil {
				return ResetProvidersResult{}, recErr
			}
			service.markProviderRescanComplete()
		}
		service.tasks.WakeDispatch()
	}
	service.publishProvider("", "reset")
	return result, nil
}

func (service *Service) resetProvidersConfigLocked() (ResetProvidersResult, error) {
	backups := []ProviderConfigBackupFile{}
	if service.dataDir != "" {
		type archiveSource struct {
			fileName string
			prefix   string
		}
		for _, source := range []archiveSource{
			{fileName: providerPrimaryFile, prefix: "providers.json.corrupt"},
			{fileName: providerBackupFile, prefix: "providers.json.bak.corrupt"},
		} {
			path := filepath.Join(service.dataDir, source.fileName)
			info, err := os.Lstat(path)
			if errors.Is(err, fs.ErrNotExist) {
				continue
			}
			if err != nil {
				return ResetProvidersResult{}, err
			}
			if !info.Mode().IsRegular() {
				return ResetProvidersResult{}, fmt.Errorf("generation: provider config target is not a regular file: %s", source.fileName)
			}
			content, err := os.ReadFile(path)
			if err != nil {
				return ResetProvidersResult{}, err
			}
			archiveName, err := service.writeCorruptArchiveLocked(source.prefix, content)
			if err != nil {
				return ResetProvidersResult{}, err
			}
			fileID := service.registerFileLocked(archiveName)
			backups = append(backups, ProviderConfigBackupFile{
				FileID: fileID,
				Path:   filepath.Join(service.dataDir, archiveName),
			})
		}
		clean, err := encodeProviderConfig(nil)
		if err != nil {
			return ResetProvidersResult{}, err
		}
		if err := writeFileAtomic(service.dataDir, providerPrimaryFile, clean); err != nil {
			return ResetProvidersResult{}, err
		}
		if err := os.Remove(filepath.Join(service.dataDir, providerBackupFile)); err != nil && !errors.Is(err, fs.ErrNotExist) {
			return ResetProvidersResult{}, err
		}
	}
	if service.cache != nil {
		_ = service.cache.ClearAll()
	}
	service.providers = []*Provider{}
	service.storeStatus = ProviderStoreStatusReady
	service.recovery = nil
	service.protection = nil
	return ResetProvidersResult{
		Backups: backups,
		State: ProvidersState{
			Status:    ProviderStoreStatusReady,
			Providers: []ProviderSummary{},
		},
	}, nil
}

func (service *Service) ResolveConfigFileTarget(target ProviderConfigFileTarget) (string, error) {
	if service == nil || service.dataDir == "" {
		return "", ErrProviderConfigFileForbidden
	}
	baseName := ""
	switch target.Kind {
	case "primary":
		baseName = providerPrimaryFile
	case "backup":
		baseName = providerBackupFile
	case "corrupt":
		if target.FileID == "" {
			return "", ErrProviderConfigFileForbidden
		}
		service.mu.RLock()
		registered, ok := service.registered[target.FileID]
		service.mu.RUnlock()
		if !ok {
			return "", ErrProviderConfigFileForbidden
		}
		if !strings.HasPrefix(registered, "providers.json.corrupt.") &&
			!strings.HasPrefix(registered, "providers.json.bak.corrupt.") {
			return "", ErrProviderConfigFileForbidden
		}
		baseName = registered
	default:
		return "", ErrProviderConfigFileForbidden
	}
	if baseName == "" || filepath.Base(baseName) != baseName {
		return "", ErrProviderConfigFileForbidden
	}
	dataDir := filepath.Clean(service.dataDir)
	path := filepath.Clean(filepath.Join(service.dataDir, baseName))
	if filepath.Dir(path) != dataDir {
		return "", ErrProviderConfigFileForbidden
	}
	info, err := os.Lstat(path)
	if err != nil {
		return "", ErrProviderConfigFileForbidden
	}
	if info.Mode()&os.ModeSymlink != 0 || !info.Mode().IsRegular() {
		return "", ErrProviderConfigFileForbidden
	}
	return path, nil
}

func (service *Service) persistProvidersLocked(providers []*Provider) error {
	if service.isReadOnlyProtectedLocked() {
		return ErrProviderStoreProtected
	}
	encoded, err := encodeProviderConfig(providers)
	if err != nil {
		return err
	}
	if service.dataDir == "" {
		return nil
	}
	currentPath := filepath.Join(service.dataDir, providerPrimaryFile)
	if current, readErr := os.ReadFile(currentPath); readErr == nil {
		if _, decodeErr := service.decodeProviderConfig(current); decodeErr == nil {
			if err := writeFileAtomic(service.dataDir, providerBackupFile, current); err != nil {
				return fmt.Errorf("persist providers backup: %w", err)
			}
		}
	}
	if err := writeFileAtomic(service.dataDir, providerPrimaryFile, encoded); err != nil {
		return fmt.Errorf("persist providers: %w", err)
	}
	return nil
}

func writeFileAtomic(dataDir, name string, content []byte) error {
	if dataDir == "" {
		return nil
	}
	if err := os.MkdirAll(dataDir, 0o700); err != nil {
		return err
	}
	temporary, err := os.CreateTemp(dataDir, "."+name+".tmp-*")
	if err != nil {
		return err
	}
	path := temporary.Name()
	defer func() { _ = os.Remove(path) }()
	if _, err := temporary.Write(content); err != nil {
		_ = temporary.Close()
		return err
	}
	if err := temporary.Sync(); err != nil {
		_ = temporary.Close()
		return err
	}
	if err := temporary.Chmod(0o600); err != nil {
		_ = temporary.Close()
		return err
	}
	if err := temporary.Close(); err != nil {
		return err
	}
	return os.Rename(path, filepath.Join(dataDir, name))
}
