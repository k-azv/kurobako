//go:build linux

package mediajob

import (
	"context"
	"os/exec"
	"strings"

	"github.com/k-azv/kurobako/internal/platform"
)

var defaultOverlayFontPatterns = []string{
	"sans-serif:lang=zh-cn",
	"sans-serif:lang=zh",
	"sans-serif",
}

func listOverlayFonts(ctx context.Context) (OverlayFontCatalog, error) {
	listOut, err := exec.CommandContext(ctx, "fc-list", "--format=%{family}\t%{familylang}\t%{lang}\n").Output()
	if err != nil {
		if ctxErr := ctx.Err(); ctxErr != nil {
			return OverlayFontCatalog{}, ctxErr
		}
		if isExecutableMissing(err) {
			return OverlayFontCatalog{}, nil
		}
		return OverlayFontCatalog{}, platform.WrapAppError(CodeLocalTranscodeFailed, nil, err)
	}

	defaultFamily := ""
	for _, pattern := range defaultOverlayFontPatterns {
		match, found, missing, matchErr := runFCMatch(ctx, pattern)
		if matchErr != nil {
			return OverlayFontCatalog{}, matchErr
		}
		if missing {
			return OverlayFontCatalog{}, nil
		}
		if found {
			defaultFamily = match.canonicalFamily
			break
		}
	}
	return buildOverlayFontCatalog(string(listOut), defaultFamily), nil
}

func resolveOverlayFont(ctx context.Context, requestedFamily string, isBold bool) (resolvedOverlayFont, error) {
	requested := strings.TrimSpace(requestedFamily)
	var baseMatch fcMatchResult
	if requested == "" {
		found := false
		for _, pattern := range defaultOverlayFontPatterns {
			match, ok, missing, err := runFCMatch(ctx, pattern)
			if err != nil {
				return resolvedOverlayFont{}, err
			}
			if missing {
				return resolvedOverlayFont{}, platform.NewAppError(CodeVideoOverlayTextFontUnavailable, nil)
			}
			if ok {
				baseMatch = match
				found = true
				break
			}
		}
		if !found {
			return resolvedOverlayFont{}, platform.NewAppError(CodeVideoOverlayTextFontUnavailable, nil)
		}
	} else {
		match, ok, missing, err := runFCMatch(ctx, escapeFontconfigFamily(requested))
		if err != nil {
			return resolvedOverlayFont{}, err
		}
		if missing || !ok || !match.hasAlias(requested) {
			return resolvedOverlayFont{}, platform.NewAppError(CodeVideoOverlayTextFontUnavailable, nil)
		}
		baseMatch = match
	}

	metricMatch := baseMatch
	syntheticBold := false
	if isBold {
		if boldMatch, ok, _, err := runFCMatch(ctx, escapeFontconfigFamily(baseMatch.canonicalFamily)+":weight=bold"); err == nil && ok && boldMatch.hasAlias(baseMatch.canonicalFamily) {
			metricMatch = boldMatch
			syntheticBold = boldMatch.filePath == baseMatch.filePath && boldMatch.rawIndex == baseMatch.rawIndex
		} else if err != nil {
			return resolvedOverlayFont{}, err
		} else {
			syntheticBold = true
		}
	}

	metrics := readOverlayFontMetrics(metricMatch.filePath, metricMatch.rawIndex)
	metrics.syntheticBold = syntheticBold
	return resolvedOverlayFont{
		canonicalFamily: baseMatch.canonicalFamily,
		filePath:        metricMatch.filePath,
		rawIndex:        metricMatch.rawIndex,
		metrics:         metrics,
	}, nil
}

func runFCMatch(ctx context.Context, pattern string) (match fcMatchResult, found bool, missing bool, err error) {
	out, cmdErr := exec.CommandContext(ctx, "fc-match", "--format=%{family}\t%{familylang}\t%{file}\t%{index}\n", pattern).Output()
	if cmdErr != nil {
		if ctxErr := ctx.Err(); ctxErr != nil {
			return fcMatchResult{}, false, false, ctxErr
		}
		if isExecutableMissing(cmdErr) {
			return fcMatchResult{}, false, true, nil
		}
		return fcMatchResult{}, false, false, nil
	}
	parsed, ok := parseFCMatchLine(string(out))
	return parsed, ok, false, nil
}
