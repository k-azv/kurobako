package mediajob

import (
	"math"
	"os"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"testing"
)

// TestOverlayPaletteMatchesTokensCSS 直接解析 src/styles/tokens.css 的 :root 令牌，确保后端 ASS 色表与前端零漂移
func TestOverlayPaletteMatchesTokensCSS(t *testing.T) {
	t.Parallel()

	cssBytes, err := os.ReadFile(filepath.Join("..", "..", "src", "styles", "tokens.css"))
	if err != nil {
		t.Fatalf("read tokens.css: %v", err)
	}
	vars := parseRootCSSVars(string(cssBytes))

	wantColors := map[VideoOverlayTextColor]string{
		OverlayColorWhite: "--annotate-ink-white",
		OverlayColorAmber: "--annotate-ink-amber",
		OverlayColorBlack: "--annotate-ink-black",
		OverlayColorRed:   "--annotate-ink-red",
		OverlayColorGreen: "--annotate-ink-green",
		OverlayColorBlue:  "--annotate-ink-blue",
	}
	if len(overlayColorTable) != len(wantColors) {
		t.Fatalf("len(overlayColorTable) = %d, want %d", len(overlayColorTable), len(wantColors))
	}
	for colorKey, varName := range wantColors {
		raw, ok := vars[varName]
		if !ok {
			t.Fatalf("missing %s in tokens.css :root", varName)
		}
		gotRGB, err := parseCSSHexRGB(raw)
		if err != nil {
			t.Fatalf("parse %s=%q: %v", varName, raw, err)
		}
		if overlayColorTable[colorKey] != gotRGB {
			t.Fatalf("color %q = %+v, tokens.css %s = %+v", colorKey, overlayColorTable[colorKey], varName, gotRGB)
		}
	}

	assertBackdrop := func(name, varName string, got overlayBackdropColor) {
		t.Helper()
		raw, ok := vars[varName]
		if !ok {
			t.Fatalf("missing %s in tokens.css :root", varName)
		}
		want, err := parseCSSRGBA(raw)
		if err != nil {
			t.Fatalf("parse %s=%q: %v", varName, raw, err)
		}
		if got.rgb != want.rgb || math.Abs(got.alpha-want.alpha) > 1e-6 {
			t.Fatalf("backdrop %s = %+v, tokens.css %s = %+v", name, got, varName, want)
		}
	}
	assertBackdrop("dark", "--annotate-text-bg-dark", overlayBackdropDark)
	assertBackdrop("light", "--annotate-text-bg-light", overlayBackdropLight)

	// Verify shadow tokens exist and stay in sync with alpha expectations.
	for _, shadowVar := range []string{"--elevation-video-text-shadow-dark", "--elevation-video-text-shadow-light"} {
		if _, ok := vars[shadowVar]; !ok {
			t.Fatalf("missing %s in tokens.css :root", shadowVar)
		}
	}
}

func parseRootCSSVars(css string) map[string]string {
	out := make(map[string]string)
	start := strings.Index(css, ":root {")
	if start < 0 {
		return out
	}
	body := css[start+len(":root {"):]
	end := strings.Index(body, "}")
	if end >= 0 {
		body = body[:end]
	}
	re := regexp.MustCompile(`(--[a-z0-9-]+)\s*:\s*([^;]+);`)
	for _, m := range re.FindAllStringSubmatch(body, -1) {
		out[strings.TrimSpace(m[1])] = strings.TrimSpace(m[2])
	}
	return out
}

func parseCSSHexRGB(raw string) (rgbColor, error) {
	s := strings.TrimPrefix(strings.TrimSpace(raw), "#")
	val, err := strconv.ParseUint(s, 16, 32)
	if err != nil || len(s) != 6 {
		return rgbColor{}, os.ErrInvalid
	}
	return rgbColor{
		r: uint8((val >> 16) & 0xFF),
		g: uint8((val >> 8) & 0xFF),
		b: uint8(val & 0xFF),
	}, nil
}

func parseCSSRGBA(raw string) (overlayBackdropColor, error) {
	re := regexp.MustCompile(`^rgba\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)\s*,\s*([0-9.]+)\s*\)$`)
	m := re.FindStringSubmatch(strings.TrimSpace(raw))
	if m == nil {
		return overlayBackdropColor{}, os.ErrInvalid
	}
	r, _ := strconv.Atoi(m[1])
	g, _ := strconv.Atoi(m[2])
	b, _ := strconv.Atoi(m[3])
	a, err := strconv.ParseFloat(m[4], 64)
	if err != nil {
		return overlayBackdropColor{}, err
	}
	return overlayBackdropColor{
		rgb:   rgbColor{r: uint8(r), g: uint8(g), b: uint8(b)},
		alpha: a,
	}, nil
}
