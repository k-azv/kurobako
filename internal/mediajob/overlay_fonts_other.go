//go:build !linux

package mediajob

import (
	"context"

	"github.com/k-azv/kurobako/internal/platform"
)

func listOverlayFonts(_ context.Context) (OverlayFontCatalog, error) {
	return OverlayFontCatalog{Fonts: []OverlayFontOption{}}, nil
}

func resolveOverlayFont(_ context.Context, _ string, _ bool) (resolvedOverlayFont, error) {
	return resolvedOverlayFont{}, platform.NewAppError(CodeVideoOverlayTextFontUnavailable, nil)
}
