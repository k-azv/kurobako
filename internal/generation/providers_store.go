package generation

import (
	"encoding/json"
	"errors"
	"fmt"
	"io/fs"
	"os"
	"path/filepath"
)

type providerFile struct {
	Providers []Provider `json:"providers"`
}

func (service *Service) loadProviders() error {
	if service.dataDir == "" {
		return nil
	}
	path := filepath.Join(service.dataDir, "providers.json")
	raw, err := os.ReadFile(path)
	if err != nil {
		if errors.Is(err, fs.ErrNotExist) {
			return nil
		}
		return err
	}
	decoded := providerFile{}
	if err := json.Unmarshal(raw, &decoded); err != nil {
		return fmt.Errorf("decode %s: %w", path, err)
	}
	providers := make([]*Provider, 0, len(decoded.Providers))
	seen := map[string]bool{}
	names := map[string]bool{}
	for index := range decoded.Providers {
		provider := decoded.Providers[index]
		if provider.ID == "" || seen[provider.ID] {
			return fmt.Errorf("invalid duplicate or empty provider id in %s", path)
		}
		if provider.Name == "" || names[provider.Name] {
			return fmt.Errorf("invalid duplicate or empty provider name in %s", path)
		}
		seen[provider.ID] = true
		names[provider.Name] = true
		provider.ManualModels = append([]string{}, provider.ManualModels...)
		provider.DiscoveredModels = append([]string{}, provider.DiscoveredModels...)
		if err := service.applyProviderFields(
			&provider,
			provider.Name,
			provider.Track,
			provider.PresetID,
			provider.SiteID,
			provider.Protocol,
			provider.BaseURL,
			provider.APIKey,
			provider.ManualModels,
		); err != nil {
			return fmt.Errorf("invalid provider configuration in %s: %w", path, err)
		}
		providers = append(providers, &provider)
	}
	service.providers = providers
	return nil
}

func (service *Service) persistProvidersLocked(providers []*Provider) error {
	if service.dataDir == "" {
		return nil
	}
	payload := providerFile{Providers: make([]Provider, 0, len(providers))}
	for _, provider := range providers {
		payload.Providers = append(payload.Providers, *provider)
	}
	encoded, err := json.Marshal(payload)
	if err != nil {
		return err
	}
	if err := writeFileAtomic(service.dataDir, "providers.json", encoded); err != nil {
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
