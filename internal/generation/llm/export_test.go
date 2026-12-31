package llm

// NewModelsDevCatalog 仅供 internal/generation/llm 测试使用；生产装配经 Register 统一构造并挂载目录
func NewModelsDevCatalog(dataDir string) *ModelsDevCatalog {
	return newModelsDevCatalog(Options{DataDir: dataDir})
}
