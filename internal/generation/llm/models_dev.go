package llm

import (
	"bytes"
	"compress/gzip"
	"context"
	_ "embed"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"slices"
	"sort"
	"strings"
	"sync"
	"time"

	"github.com/k-azv/kurobako/internal/generation"
	"github.com/k-azv/kurobako/internal/platform"
)

//go:embed models_dev_snapshot.json.gz
var modelsDevSnapshotGzip []byte

//go:generate go run gen_models_dev_snapshot.go

const (
	modelsDevCacheSchemaVersion = 1
	modelsDevCacheFileName      = "models_dev_cache.json"
	modelsDevCacheTTL           = 24 * time.Hour
	modelsDevFetchTimeout       = 15 * time.Second
	modelsDevMaxResponseSize    = 64 << 20
)

type compactTextModel struct {
	ID               string                       `json:"id"`
	Name             string                       `json:"name"`
	Vision           bool                         `json:"vision"`
	Reasoning        bool                         `json:"reasoning"`
	SupportedEfforts []generation.ReasoningEffort `json:"supported_efforts,omitempty"`
	DefaultEffort    generation.ReasoningEffort   `json:"default_effort,omitempty"`
	MaxOutputTokens  int                          `json:"max_output_tokens"`
	DefaultProtocol  string                       `json:"default_protocol,omitempty"`
}

type modelsDevCacheFile struct {
	SchemaVersion int                         `json:"schema_version"`
	FetchedAt     string                      `json:"fetched_at,omitempty"`
	Models        map[string]compactTextModel `json:"models"`
}

type modelsDevIndex struct {
	exact      map[string]compactTextModel
	normalized map[string]compactTextModel
	references []generation.TextModelReference
	source     generation.TextCatalogSource
}

// ModelsDevCatalog 提供 3 级确定性文本模型元数据匹配并允许后台原子替换内存索引
type ModelsDevCatalog struct {
	mu           sync.RWMutex
	index        *modelsDevIndex
	fetchedAt    time.Time
	dataDir      string
	httpClient   *http.Client
	modelsDevURL string
	now          func() time.Time
	onRefreshed  func()

	refreshMu   sync.Mutex
	refreshDone chan struct{}
}

var embeddedModelsDevIndex = sync.OnceValue(func() *modelsDevIndex {
	return buildModelsDevIndex(loadEmbeddedModelsDevSnapshot(), generation.TextCatalogSourceEmbedded)
})

// NewModelsDevCatalog 加载独立缓存 <dataDir>/models_dev_cache.json，缺失或损坏时回退共享内嵌快照
func NewModelsDevCatalog(dataDir string) *ModelsDevCatalog {
	return newModelsDevCatalog(Options{DataDir: dataDir})
}

func newModelsDevCatalog(opts Options) *ModelsDevCatalog {
	modelsDevURL := strings.TrimSpace(opts.ModelsDevURL)
	if modelsDevURL == "" {
		modelsDevURL = defaultModelsDevURL
	}
	now := opts.Now
	if now == nil {
		now = time.Now
	}
	catalog := &ModelsDevCatalog{
		dataDir:      opts.DataDir,
		httpClient:   opts.HTTPClient,
		modelsDevURL: modelsDevURL,
		now:          now,
	}
	if cacheModels, fetchedAt, ok := readModelsDevCache(opts.DataDir); ok {
		catalog.fetchedAt = parseModelsDevFetchedAt(fetchedAt)
		catalog.index = buildModelsDevIndex(cacheModels, generation.TextCatalogSourceOnline)
	} else {
		catalog.index = embeddedModelsDevIndex()
	}
	return catalog
}

// SetOnRefreshed 注册在线刷新完成回调；回调在内存索引原子替换并释放目录锁后、Refresh 结束单飞前同步执行，
// 禁止在回调内同步重入 Refresh（会等待自身 refreshDone 而死锁），缓存命中跳过或失败刷新不触发回调
func (catalog *ModelsDevCatalog) SetOnRefreshed(fn func()) {
	if catalog == nil {
		return
	}
	catalog.mu.Lock()
	catalog.onRefreshed = fn
	catalog.mu.Unlock()
}

func (catalog *ModelsDevCatalog) notifyRefreshed() {
	catalog.mu.RLock()
	fn := catalog.onRefreshed
	catalog.mu.RUnlock()
	if fn != nil {
		fn()
	}
}

// RefreshAsync 在后台单飞拉取 models.dev 并静默忽略任何失败，永不阻塞调用方
func (catalog *ModelsDevCatalog) RefreshAsync(ctx context.Context) {
	if catalog == nil {
		return
	}
	if ctx == nil {
		ctx = context.Background()
	}
	go func() {
		_ = catalog.Refresh(ctx)
	}()
}

// Refresh 同步执行单飞刷新；24h 内缓存有效时跳过网络请求
func (catalog *ModelsDevCatalog) Refresh(ctx context.Context) error {
	if catalog == nil {
		return nil
	}
	if ctx == nil {
		ctx = context.Background()
	}
	catalog.refreshMu.Lock()
	if done := catalog.refreshDone; done != nil {
		catalog.refreshMu.Unlock()
		select {
		case <-done:
			return nil
		case <-ctx.Done():
			return ctx.Err()
		}
	}
	done := make(chan struct{})
	catalog.refreshDone = done
	catalog.refreshMu.Unlock()

	err := catalog.refreshOnce(ctx)

	catalog.refreshMu.Lock()
	catalog.refreshDone = nil
	close(done)
	catalog.refreshMu.Unlock()
	return err
}

func (catalog *ModelsDevCatalog) refreshOnce(ctx context.Context) error {
	now := catalog.now()
	catalog.mu.RLock()
	fetchedAt := catalog.fetchedAt
	catalog.mu.RUnlock()
	if !fetchedAt.IsZero() && now.Sub(fetchedAt) < modelsDevCacheTTL {
		return nil
	}
	providers, err := catalog.fetchModelsDev(ctx)
	if err != nil {
		return err
	}
	models := compactModelsDevModels(providers)
	if len(models) == 0 {
		return fmt.Errorf("llm: models.dev returned no text models")
	}
	index := buildModelsDevIndex(models, generation.TextCatalogSourceOnline)
	if err := writeModelsDevCache(catalog.dataDir, modelsDevCacheFile{
		SchemaVersion: modelsDevCacheSchemaVersion,
		FetchedAt:     now.UTC().Format(time.RFC3339),
		Models:        models,
	}); err != nil {
		return err
	}
	catalog.mu.Lock()
	catalog.index = index
	catalog.fetchedAt = now.UTC()
	catalog.mu.Unlock()
	catalog.notifyRefreshed()
	return nil
}

type modelsDevProvider struct {
	NPM    string                    `json:"npm"`
	Models map[string]modelsDevModel `json:"models"`
}

type modelsDevReasoningOption struct {
	Type    string   `json:"type"`
	Values  []string `json:"values"`
	Default string   `json:"default"`
}

type modelsDevModel struct {
	ID               string                     `json:"id"`
	Name             string                     `json:"name"`
	Reasoning        bool                       `json:"reasoning"`
	ReasoningOptions []modelsDevReasoningOption `json:"reasoning_options"`
	Attachment       bool                       `json:"attachment"`
	Modalities       *struct {
		Input  []string `json:"input"`
		Output []string `json:"output"`
	} `json:"modalities"`
	Limit *struct {
		Output int `json:"output"`
	} `json:"limit"`
	Provider *struct {
		NPM string `json:"npm"`
	} `json:"provider"`
}

func (catalog *ModelsDevCatalog) fetchModelsDev(ctx context.Context) (map[string]modelsDevProvider, error) {
	client := catalog.httpClient
	var closeIdle func()
	if client == nil {
		created := platform.NewHTTPClient(modelsDevFetchTimeout)
		client = created
		closeIdle = created.CloseIdleConnections
	}
	if closeIdle != nil {
		defer closeIdle()
	}
	fetchCtx, cancel := context.WithTimeout(ctx, modelsDevFetchTimeout)
	defer cancel()
	request, err := http.NewRequestWithContext(fetchCtx, http.MethodGet, catalog.modelsDevURL, nil)
	if err != nil {
		return nil, err
	}
	request.Header.Set("Accept", "application/json")
	request.Header.Set("User-Agent", llmUserAgent)
	scoped := platform.WrapCredentialScopedClient(client, platform.CredentialScope{BaseURL: catalog.modelsDevURL})
	response, err := scoped.Do(request)
	if err != nil {
		return nil, err
	}
	defer response.Body.Close()
	if response.StatusCode < http.StatusOK || response.StatusCode >= http.StatusMultipleChoices {
		return nil, fmt.Errorf("llm: models.dev refresh status %d", response.StatusCode)
	}
	data, err := io.ReadAll(io.LimitReader(response.Body, modelsDevMaxResponseSize))
	if err != nil {
		return nil, err
	}
	var providers map[string]modelsDevProvider
	if err := json.Unmarshal(data, &providers); err != nil {
		return nil, err
	}
	return providers, nil
}

// zai/zhipuai 与 moonshotai 排在 alibaba 之前，避免百炼转售的 GLM/Kimi 覆盖原厂推理档位元数据
var modelsDevFirstPartyProviders = map[string]int{
	"openai": 0, "anthropic": 1, "google": 2, "deepseek": 3, "minimax": 4,
	"zai": 5, "zhipuai": 6, "xai": 7, "moonshotai": 8, "moonshotai-cn": 9,
	"mistral": 10, "alibaba": 11, "qwen": 12,
}

func modelsDevProviderPriority(providerID string) int {
	if rank, ok := modelsDevFirstPartyProviders[strings.ToLower(strings.TrimSpace(providerID))]; ok {
		return rank
	}
	return len(modelsDevFirstPartyProviders)
}

func compactModelsDevModels(providers map[string]modelsDevProvider) map[string]compactTextModel {
	providerIDs := make([]string, 0, len(providers))
	for providerID := range providers {
		providerIDs = append(providerIDs, providerID)
	}
	sort.Slice(providerIDs, func(left, right int) bool {
		leftRank := modelsDevProviderPriority(providerIDs[left])
		rightRank := modelsDevProviderPriority(providerIDs[right])
		if leftRank != rightRank {
			return leftRank < rightRank
		}
		return providerIDs[left] < providerIDs[right]
	})
	winner := map[string]compactTextModel{}
	for _, providerID := range providerIDs {
		provider := providers[providerID]
		modelKeys := make([]string, 0, len(provider.Models))
		for modelKey := range provider.Models {
			modelKeys = append(modelKeys, modelKey)
		}
		sort.Slice(modelKeys, func(left, right int) bool {
			leftID := strings.TrimSpace(provider.Models[modelKeys[left]].ID)
			if leftID == "" {
				leftID = strings.TrimSpace(modelKeys[left])
			}
			rightID := strings.TrimSpace(provider.Models[modelKeys[right]].ID)
			if rightID == "" {
				rightID = strings.TrimSpace(modelKeys[right])
			}
			leftPrefixed := strings.ContainsRune(leftID, '/')
			rightPrefixed := strings.ContainsRune(rightID, '/')
			if leftPrefixed != rightPrefixed {
				return !leftPrefixed
			}
			return modelKeys[left] < modelKeys[right]
		})
		for _, modelKey := range modelKeys {
			model := provider.Models[modelKey]
			rawID := strings.TrimSpace(model.ID)
			if rawID == "" {
				rawID = strings.TrimSpace(modelKey)
			}
			if rawID == "" || !isTextOutputModel(rawID, model) {
				continue
			}
			// 按去前缀 bare ID 归并，防止中转站带命名空间前缀的条目（如 openai/gpt-4o）覆盖原厂条目
			bareID := stripModelIDPrefixes(rawID)
			lowerBareID := strings.ToLower(bareID)
			if lowerBareID == "" {
				continue
			}
			if _, exists := winner[lowerBareID]; exists {
				continue
			}
			name := strings.TrimSpace(model.Name)
			if name == "" {
				name = bareID
			}
			maxOutput := 0
			if model.Limit != nil && model.Limit.Output > 0 {
				maxOutput = model.Limit.Output
			}
			supportedEfforts, defaultEffort := parseModelsDevReasoning(model)
			winner[lowerBareID] = compactTextModel{
				ID:               bareID,
				Name:             name,
				Vision:           modelVision(model),
				Reasoning:        model.Reasoning,
				SupportedEfforts: supportedEfforts,
				DefaultEffort:    defaultEffort,
				MaxOutputTokens:  maxOutput,
				DefaultProtocol:  modelsDevDefaultProtocol(model, provider),
			}
		}
	}
	models := make(map[string]compactTextModel, len(winner))
	for _, model := range winner {
		models[model.ID] = model
	}
	return models
}

// modelsDevDefaultProtocol 按 model.provider.npm → provider.npm 首个非空值映射标准 llm 协议绑定，未知或缺失返回空串
func modelsDevDefaultProtocol(model modelsDevModel, provider modelsDevProvider) string {
	npm := strings.TrimSpace(provider.NPM)
	if model.Provider != nil {
		if override := strings.TrimSpace(model.Provider.NPM); override != "" {
			npm = override
		}
	}
	switch npm {
	case "@ai-sdk/openai":
		return generation.BindingLLMOpenAIResponses
	case "@ai-sdk/anthropic":
		return generation.BindingLLMAnthropicMessages
	case "@ai-sdk/google":
		return generation.BindingLLMGoogleGemini
	case "@ai-sdk/openai-compatible", "@ai-sdk/xai", "@ai-sdk/mistral":
		return generation.BindingLLMOpenAIChat
	default:
		return ""
	}
}

// CompactModelsDevRawJSON 将上游 models.dev api.json 压缩为运行时缓存文件 JSON（不含 fetched_at）
func CompactModelsDevRawJSON(raw []byte) ([]byte, error) {
	var providers map[string]modelsDevProvider
	if err := json.Unmarshal(raw, &providers); err != nil {
		return nil, err
	}
	models := compactModelsDevModels(providers)
	if len(models) == 0 {
		return nil, fmt.Errorf("llm: models.dev returned no text models")
	}
	return json.Marshal(modelsDevCacheFile{SchemaVersion: modelsDevCacheSchemaVersion, Models: models})
}

func parseModelsDevReasoning(model modelsDevModel) ([]generation.ReasoningEffort, generation.ReasoningEffort) {
	if !model.Reasoning || len(model.ReasoningOptions) == 0 {
		return nil, ""
	}
	hasToggle := false
	seen := make(map[generation.ReasoningEffort]bool, len(generation.AllReasoningEfforts))
	var defaultEffort generation.ReasoningEffort
	for _, option := range model.ReasoningOptions {
		switch strings.ToLower(strings.TrimSpace(option.Type)) {
		case "toggle":
			hasToggle = true
		case "effort":
			for _, rawValue := range option.Values {
				if effort, ok := parseModelsDevEffort(rawValue); ok {
					seen[effort] = true
				}
			}
			if effort, ok := parseModelsDevEffort(option.Default); ok {
				defaultEffort = effort
			}
		}
	}
	if len(seen) == 0 {
		return nil, ""
	}
	if hasToggle {
		seen[generation.ReasoningEffortOff] = true
	}
	normalized := normalizeReasoningEfforts(seen)
	if defaultEffort != "" && !seen[defaultEffort] {
		defaultEffort = ""
	}
	return normalized, defaultEffort
}

func parseModelsDevEffort(raw string) (generation.ReasoningEffort, bool) {
	switch strings.ToLower(strings.TrimSpace(raw)) {
	case "none", "off":
		return generation.ReasoningEffortOff, true
	case "minimal":
		return generation.ReasoningEffortMinimal, true
	case "low":
		return generation.ReasoningEffortLow, true
	case "medium":
		return generation.ReasoningEffortMedium, true
	case "high":
		return generation.ReasoningEffortHigh, true
	case "xhigh":
		return generation.ReasoningEffortXHigh, true
	case "max":
		return generation.ReasoningEffortMax, true
	default:
		return "", false
	}
}

func normalizeReasoningEfforts(seen map[generation.ReasoningEffort]bool) []generation.ReasoningEffort {
	if len(seen) == 0 {
		return nil
	}
	efforts := make([]generation.ReasoningEffort, 0, len(seen))
	for _, effort := range generation.AllReasoningEfforts {
		if seen[effort] {
			efforts = append(efforts, effort)
		}
	}
	return efforts
}

func isValidReasoningEffort(effort generation.ReasoningEffort) bool {
	return slices.Contains(generation.AllReasoningEfforts, effort)
}

func isTextOutputModel(modelID string, model modelsDevModel) bool {
	if model.Modalities != nil && len(model.Modalities.Output) > 0 {
		hasText := false
		for _, output := range model.Modalities.Output {
			if strings.EqualFold(strings.TrimSpace(output), "text") {
				hasText = true
				break
			}
		}
		if !hasText {
			return false
		}
	}
	lowerID := strings.ToLower(modelID)
	return !strings.Contains(lowerID, "embedding") && !strings.Contains(lowerID, "moderation")
}

func modelVision(model modelsDevModel) bool {
	if model.Modalities != nil && model.Modalities.Input != nil {
		for _, input := range model.Modalities.Input {
			if strings.EqualFold(strings.TrimSpace(input), "image") {
				return true
			}
		}
		return false
	}
	return model.Attachment
}

func writeModelsDevCache(dataDir string, file modelsDevCacheFile) error {
	dataDir = strings.TrimSpace(dataDir)
	if dataDir == "" {
		return nil
	}
	if err := os.MkdirAll(dataDir, 0o700); err != nil {
		return err
	}
	encoded, err := json.Marshal(file)
	if err != nil {
		return err
	}
	temp, err := os.CreateTemp(dataDir, ".models_dev_cache-*.tmp")
	if err != nil {
		return err
	}
	tempName := temp.Name()
	cleanup := func() {
		_ = temp.Close()
		_ = os.Remove(tempName)
	}
	if err := temp.Chmod(0o600); err != nil {
		cleanup()
		return err
	}
	if _, err := temp.Write(encoded); err != nil {
		cleanup()
		return err
	}
	if err := temp.Sync(); err != nil {
		cleanup()
		return err
	}
	if err := temp.Close(); err != nil {
		_ = os.Remove(tempName)
		return err
	}
	if err := os.Rename(tempName, filepath.Join(dataDir, modelsDevCacheFileName)); err != nil {
		_ = os.Remove(tempName)
		return err
	}
	return nil
}

func (catalog *ModelsDevCatalog) LookupTextModel(modelID string) (generation.TextModelMetadata, bool) {
	catalog.mu.RLock()
	index := catalog.index
	catalog.mu.RUnlock()
	if index == nil {
		return generation.TextModelMetadata{}, false
	}
	return index.lookup(modelID)
}

func (catalog *ModelsDevCatalog) LookupExactTextModel(canonicalID string) (generation.TextModelMetadata, generation.TextCatalogSource, bool) {
	catalog.mu.RLock()
	index := catalog.index
	catalog.mu.RUnlock()
	if index == nil {
		return generation.TextModelMetadata{}, "", false
	}
	return index.lookupExact(canonicalID)
}

func (catalog *ModelsDevCatalog) ListTextModelReferences() []generation.TextModelReference {
	catalog.mu.RLock()
	index := catalog.index
	catalog.mu.RUnlock()
	if index == nil {
		return nil
	}
	return slices.Clone(index.references)
}

func (index *modelsDevIndex) lookup(modelID string) (generation.TextModelMetadata, bool) {
	id := strings.ToLower(strings.TrimSpace(modelID))
	if id == "" {
		return generation.TextModelMetadata{}, false
	}
	if model, ok := index.exact[id]; ok {
		return textMetadataOf(model), true
	}
	bare := stripModelIDPrefixes(id)
	if bare == "" {
		return generation.TextModelMetadata{}, false
	}
	if model, ok := index.exact[bare]; ok {
		return textMetadataOf(model), true
	}
	if model, ok := index.normalized[normalizeModelID(bare)]; ok {
		return textMetadataOf(model), true
	}
	return generation.TextModelMetadata{}, false
}

func (index *modelsDevIndex) lookupExact(canonicalID string) (generation.TextModelMetadata, generation.TextCatalogSource, bool) {
	id := strings.ToLower(strings.TrimSpace(canonicalID))
	if id == "" {
		return generation.TextModelMetadata{}, index.source, false
	}
	model, ok := index.exact[id]
	if !ok {
		return generation.TextModelMetadata{}, index.source, false
	}
	return textMetadataOf(model), index.source, true
}

func textMetadataOf(model compactTextModel) generation.TextModelMetadata {
	return generation.TextModelMetadata{
		CanonicalID:      model.ID,
		DisplayName:      model.Name,
		Vision:           model.Vision,
		Reasoning:        model.Reasoning,
		SupportedEfforts: slices.Clone(model.SupportedEfforts),
		DefaultEffort:    model.DefaultEffort,
		MaxOutputTokens:  model.MaxOutputTokens,
		DefaultProtocol:  model.DefaultProtocol,
	}
}

func buildModelsDevIndex(models map[string]compactTextModel, source generation.TextCatalogSource) *modelsDevIndex {
	keys := make([]string, 0, len(models))
	for key := range models {
		keys = append(keys, key)
	}
	slices.Sort(keys)
	exact := make(map[string]compactTextModel, len(models))
	for _, key := range keys {
		model := models[key]
		id := strings.TrimSpace(model.ID)
		if id == "" {
			id = strings.TrimSpace(key)
		}
		lowerID := strings.ToLower(id)
		if lowerID == "" {
			continue
		}
		model.ID = id
		exact[lowerID] = model
	}
	referenceIDs := make([]string, 0, len(exact))
	for id := range exact {
		referenceIDs = append(referenceIDs, id)
	}
	sort.Strings(referenceIDs)
	references := make([]generation.TextModelReference, 0, len(referenceIDs))
	for _, id := range referenceIDs {
		model := exact[id]
		references = append(references, generation.TextModelReference{ID: model.ID, Name: model.Name})
	}
	ids := slices.Clone(referenceIDs)
	sort.Slice(ids, func(left, right int) bool {
		if len(ids[left]) != len(ids[right]) {
			return len(ids[left]) < len(ids[right])
		}
		return ids[left] < ids[right]
	})
	normalized := make(map[string]compactTextModel, len(exact))
	for _, id := range ids {
		key := normalizeModelID(id)
		if key == "" {
			continue
		}
		if _, exists := normalized[key]; exists {
			continue
		}
		normalized[key] = exact[id]
	}
	return &modelsDevIndex{exact: exact, normalized: normalized, references: references, source: source}
}

func stripModelIDPrefixes(id string) string {
	for {
		if strings.HasPrefix(id, "models/") {
			id = strings.TrimPrefix(id, "models/")
			continue
		}
		if index := strings.IndexByte(id, '/'); index >= 0 {
			id = id[index+1:]
			continue
		}
		return id
	}
}

func normalizeModelID(id string) string {
	id = strings.ToLower(strings.TrimSpace(id))
	if index := strings.IndexByte(id, ':'); index > 0 {
		id = id[:index]
	}
	if index := strings.LastIndexByte(id, '@'); index > 0 {
		id = id[:index]
	}
	for {
		trimmed, ok := stripModelIDDateSuffix(id)
		if !ok {
			break
		}
		id = trimmed
	}
	return strings.NewReplacer(".", "-", "_", "-").Replace(id)
}

func stripModelIDDateSuffix(id string) (string, bool) {
	if len(id) >= 9 && id[len(id)-9] == '-' && allDigits(id[len(id)-8:]) {
		return id[:len(id)-9], true
	}
	if len(id) >= 11 && id[len(id)-11] == '-' {
		tail := id[len(id)-10:]
		if tail[4] == '-' && tail[7] == '-' && allDigits(tail[:4]) && allDigits(tail[5:7]) && allDigits(tail[8:]) {
			return id[:len(id)-11], true
		}
	}
	return id, false
}

func allDigits(value string) bool {
	if value == "" {
		return false
	}
	for index := 0; index < len(value); index++ {
		if value[index] < '0' || value[index] > '9' {
			return false
		}
	}
	return true
}

func loadEmbeddedModelsDevSnapshot() map[string]compactTextModel {
	reader, err := gzip.NewReader(bytes.NewReader(modelsDevSnapshotGzip))
	if err != nil {
		return nil
	}
	defer reader.Close()
	data, err := io.ReadAll(reader)
	if err != nil {
		return nil
	}
	var file modelsDevCacheFile
	if err := json.Unmarshal(data, &file); err != nil || !validModelsDevFile(&file) {
		return nil
	}
	return file.Models
}

func readModelsDevCache(dataDir string) (map[string]compactTextModel, string, bool) {
	dataDir = strings.TrimSpace(dataDir)
	if dataDir == "" {
		return nil, "", false
	}
	data, err := os.ReadFile(filepath.Join(dataDir, modelsDevCacheFileName))
	if err != nil {
		return nil, "", false
	}
	var file modelsDevCacheFile
	if err := json.Unmarshal(data, &file); err != nil || !validModelsDevFile(&file) {
		return nil, "", false
	}
	return file.Models, strings.TrimSpace(file.FetchedAt), true
}

func validModelsDevFile(file *modelsDevCacheFile) bool {
	if file == nil || file.SchemaVersion != modelsDevCacheSchemaVersion || len(file.Models) == 0 {
		return false
	}
	if strings.TrimSpace(file.FetchedAt) != "" {
		if _, err := time.Parse(time.RFC3339, strings.TrimSpace(file.FetchedAt)); err != nil {
			return false
		}
	}
	for key, model := range file.Models {
		id := strings.TrimSpace(model.ID)
		if id == "" {
			id = strings.TrimSpace(key)
		}
		if id == "" {
			return false
		}
		if strings.TrimSpace(model.Name) == "" || model.MaxOutputTokens < 0 {
			return false
		}
		for _, effort := range model.SupportedEfforts {
			if !isValidReasoningEffort(effort) {
				return false
			}
		}
		if model.DefaultEffort != "" && !isValidReasoningEffort(model.DefaultEffort) {
			return false
		}
		if !isValidModelsDevDefaultProtocol(model.DefaultProtocol) {
			return false
		}
	}
	return true
}

func isValidModelsDevDefaultProtocol(protocol string) bool {
	switch protocol {
	case "", generation.BindingLLMOpenAIChat, generation.BindingLLMOpenAIResponses,
		generation.BindingLLMAnthropicMessages, generation.BindingLLMGoogleGemini:
		return true
	default:
		return false
	}
}

func parseModelsDevFetchedAt(value string) time.Time {
	parsed, err := time.Parse(time.RFC3339, strings.TrimSpace(value))
	if err != nil {
		return time.Time{}
	}
	return parsed
}
