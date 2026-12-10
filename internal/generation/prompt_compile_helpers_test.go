package generation

import (
	"github.com/k-azv/kurobako/internal/asset"
)

func archivedTextPrompt(text string) []asset.ArchivedPromptToken {
	if text == "" {
		return nil
	}
	return []asset.ArchivedPromptToken{asset.NewArchivedTextToken(text)}
}
