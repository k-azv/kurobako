package generation_test

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"unicode/utf8"

	"github.com/k-azv/kurobako/internal/generation"
	"github.com/k-azv/kurobako/internal/platform"
)

func TestValidateImageAngleParams(t *testing.T) {
	t.Parallel()
	for _, tc := range []struct {
		name      string
		azimuth   int
		elevation int
		distance  string
		extra     string
		wantCode  string
	}{
		{name: "valid default angle with extra", azimuth: 1, elevation: 0, distance: "original", extra: "  补充细节  "},
		{name: "valid all boundaries", azimuth: -180, elevation: -60, distance: "extreme_wide"},
		{name: "valid max boundaries", azimuth: 180, elevation: 60, distance: "close_up"},
		{name: "valid original with extra", azimuth: 0, elevation: 0, distance: "original", extra: "换个表情"},
		{name: "unchanged guard", azimuth: 0, elevation: 0, distance: "original", wantCode: "invalid_derivation_params"},
		{name: "unchanged guard blank extra", azimuth: 0, elevation: 0, distance: "original", extra: " \t\n ", wantCode: "invalid_derivation_params"},
		{name: "azimuth below min", azimuth: -181, elevation: 1, distance: "original", wantCode: "invalid_derivation_params"},
		{name: "azimuth above max", azimuth: 181, elevation: 1, distance: "original", wantCode: "invalid_derivation_params"},
		{name: "elevation below min", azimuth: 1, elevation: -61, distance: "original", wantCode: "invalid_derivation_params"},
		{name: "elevation above max", azimuth: 1, elevation: 61, distance: "original", wantCode: "invalid_derivation_params"},
		{name: "unknown distance", azimuth: 1, elevation: 0, distance: "zoom", wantCode: "invalid_derivation_params"},
		{name: "empty distance", azimuth: 1, elevation: 0, distance: "", wantCode: "invalid_derivation_params"},
		{name: "extra prompt too long", azimuth: 1, elevation: 0, distance: "original", extra: strings.Repeat("角", 4001), wantCode: "invalid_derivation_params"},
		{name: "extra prompt max runes", azimuth: 1, elevation: 0, distance: "original", extra: strings.Repeat("角", 4000)},
	} {
		err := generation.ValidateImageAngleParams(tc.azimuth, tc.elevation, tc.distance, tc.extra)
		if tc.wantCode == "" {
			if err != nil {
				t.Fatalf("%s: unexpected err = %v", tc.name, err)
			}
			continue
		}
		if err == nil {
			t.Fatalf("%s: expected %s, got nil", tc.name, tc.wantCode)
		}
		appErr, ok := platform.AsAppError(err)
		if !ok || appErr.Code != tc.wantCode {
			t.Fatalf("%s: err = %v, want code %s", tc.name, err, tc.wantCode)
		}
	}
}

func TestImageAngleResolutionMapping(t *testing.T) {
	t.Parallel()
	for _, tc := range []struct {
		width, height int
		want          string
	}{
		{1, 1, "1K"},
		{1500, 1000, "1K"},
		{1501, 1000, "2K"},
		{4500, 1000, "2K"},
		{4501, 1000, "4K"},
		{2000, 2000, "2K"},
		{3000, 2000, "4K"},
	} {
		if got := generation.ImageAngleResolutionForSize(tc.width, tc.height); got != tc.want {
			t.Fatalf("resolution(%d, %d) = %q, want %q", tc.width, tc.height, got, tc.want)
		}
	}
}

func TestCompileImageAnglePromptDeterministicEnglishSkeleton(t *testing.T) {
	t.Parallel()
	for _, tc := range []struct {
		name      string
		azimuth   int
		elevation int
		distance  string
		extra     string
		want      []string
		absent    []string
	}{
		{name: "front eye level original", azimuth: 0, elevation: 0, distance: "original", extra: "换机位",
			want: []string{"0 degrees", "front view", "eye-level view", "original shot scale", "unchanged", "换机位"}},
		{name: "right front three quarter slight high", azimuth: 45, elevation: 10, distance: "medium_close",
			want: []string{"45 degrees", "right front three-quarter view", "slight high-angle view", "medium close-up"}},
		{name: "left front three quarter", azimuth: -45, elevation: 0, distance: "close_up",
			want: []string{"-45 degrees", "left front three-quarter view", "extreme close-up / close-up"}},
		{name: "right profile high angle", azimuth: 90, elevation: 30, distance: "wide",
			want: []string{"90 degrees", "right side profile view", "high-angle view", "wide full-body / environmental shot"}},
		{name: "left profile", azimuth: -90, elevation: -10, distance: "original",
			want: []string{"-90 degrees", "left side profile view", "slight low-angle view"}},
		{name: "right rear three quarter", azimuth: 135, elevation: 50, distance: "extreme_wide",
			want: []string{"135 degrees", "right rear three-quarter view", "bird's-eye view", "extreme wide establishing shot"}},
		{name: "left rear three quarter low angle", azimuth: -135, elevation: -30, distance: "original",
			want: []string{"-135 degrees", "left rear three-quarter view", "low-angle view"}},
		{name: "strong low angle", azimuth: 10, elevation: -50, distance: "original",
			want: []string{"10 degrees", "slight right-front view", "strong low-angle"}},
		{name: "back view", azimuth: 180, elevation: 0, distance: "original",
			want: []string{"180 degrees", "full back view"}},
		{name: "negative back view", azimuth: -180, elevation: 0, distance: "original",
			want: []string{"-180 degrees", "full back view"}},
		{name: "slight left", azimuth: -15, elevation: 15, distance: "original",
			want: []string{"-15 degrees", "slight left-front view", "slight high-angle view"}},
		{name: "steep high angle", azimuth: 15, elevation: -15, distance: "original",
			want: []string{"slight right-front view", "slight low-angle view"}},
	} {
		got := generation.CompileImageAnglePrompt(tc.azimuth, tc.elevation, tc.distance, tc.extra)
		if again := generation.CompileImageAnglePrompt(tc.azimuth, tc.elevation, tc.distance, tc.extra); again != got {
			t.Fatalf("%s: non-deterministic compile", tc.name)
		}
		for _, want := range tc.want {
			if !strings.Contains(got, want) {
				t.Fatalf("%s: prompt missing %q:\n%s", tc.name, want, got)
			}
		}
		for _, absent := range tc.absent {
			if strings.Contains(got, absent) {
				t.Fatalf("%s: prompt unexpectedly contains %q:\n%s", tc.name, absent, got)
			}
		}
	}

	// 固定英文骨架在无补充说明时纯 ASCII
	skeleton := generation.CompileImageAnglePrompt(30, -20, "wide", "")
	if !isASCII(skeleton) {
		t.Fatalf("skeleton contains non-ASCII text without extra prompt:\n%s", skeleton)
	}
	for _, phrase := range []string{
		"identity", "appearance", "clothing", "materials", "background", "lighting", "style",
		"newly revealed", "occluded", "perspective",
	} {
		if !strings.Contains(strings.ToLower(skeleton), phrase) {
			t.Fatalf("skeleton missing consistency/surface phrase %q:\n%s", phrase, skeleton)
		}
	}
	if strings.Contains(skeleton, "Additional User Instructions") {
		t.Fatalf("empty extra prompt should not render additional instructions section:\n%s", skeleton)
	}

	// 补充说明仅裁剪首尾空白并原样保留，不写入模板文本
	extra := "  保留发饰与服饰细节\n不要改变背景  "
	prompt := generation.CompileImageAnglePrompt(45, 10, "medium_close", extra)
	if !strings.HasSuffix(prompt, "[Additional User Instructions]\n保留发饰与服饰细节\n不要改变背景") {
		t.Fatalf("extra prompt was not appended verbatim after trimming:\n%s", prompt)
	}
	if !utf8.ValidString(prompt) {
		t.Fatal("compiled prompt is not valid UTF-8")
	}
}

func isASCII(value string) bool {
	for index := 0; index < len(value); index++ {
		if value[index] >= 0x80 {
			return false
		}
	}
	return true
}

func TestListImageEditModelsFiltersProtocolSortsAndProtectedMode(t *testing.T) {
	t.Parallel()
	dataDir := t.TempDir()
	writeProvidersFixture(t, dataDir, []generation.Provider{
		{
			ID: "prov-custom-one", Name: "自定义一号", BaseURL: "https://relay-one.example.com/v1", APIKey: "key-one",
			Models: []generation.ModelEntry{
				{ModelID: "relay-image", NodeKind: generation.NodeKindImage, Source: generation.ModelSourceManual, Enabled: true, Alias: "中继图", Binding: "model/minimax/MiniMax-H3-Image"},
				{ModelID: "relay-disabled", NodeKind: generation.NodeKindImage, Source: generation.ModelSourceManual, Enabled: false, Binding: "model/minimax/MiniMax-H3-Image"},
				{ModelID: "legacy-image", NodeKind: generation.NodeKindImage, Source: generation.ModelSourceManual, Enabled: true, Binding: "model/minimax/image-01"},
				{ModelID: "relay-protocol", NodeKind: generation.NodeKindImage, Source: generation.ModelSourceManual, Enabled: true, Binding: "protocol/minimax/image"},
				{ModelID: "relay-video", NodeKind: generation.NodeKindVideo, Source: generation.ModelSourceManual, Enabled: true, Binding: "protocol/minimax/video-v2"},
			},
		},
		{
			ID: "prov-preset", Name: "预设二号", PresetID: "minimax", SiteID: "cn", APIKey: "key-two",
			Models: []generation.ModelEntry{
				{ModelID: "MiniMax-H3-Image", NodeKind: generation.NodeKindImage, Source: generation.ModelSourceBuiltin, Enabled: true},
				{ModelID: "image-01-live", NodeKind: generation.NodeKindImage, Source: generation.ModelSourceBuiltin, Enabled: true},
			},
		},
		{
			ID: "prov-custom-three", Name: "自定义三号", BaseURL: "https://relay-three.example.com/v1", APIKey: "key-three",
			Models: []generation.ModelEntry{
				{ModelID: "relay-image-two", NodeKind: generation.NodeKindImage, Source: generation.ModelSourceManual, Enabled: true, Binding: "protocol/minimax/image"},
				{ModelID: "relay-v1-protocol", NodeKind: generation.NodeKindImage, Source: generation.ModelSourceManual, Enabled: true, Binding: "protocol/minimax/image-v1"},
			},
		},
	})
	service := newTestService(t, nil, dataDir)
	result, err := service.ListImageEditModels(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	if result.ProtectedMode {
		t.Fatalf("unexpected protected mode: %#v", result)
	}
	want := []struct{ providerID, modelID string }{
		{"prov-preset", "MiniMax-H3-Image"},
		{"prov-custom-one", "relay-image"},
		{"prov-custom-one", "relay-protocol"},
		{"prov-custom-three", "relay-image-two"},
	}
	if len(result.Models) != len(want) {
		t.Fatalf("models = %#v, want %d entries", result.Models, len(want))
	}
	for index, expected := range want {
		model := result.Models[index]
		if model.ProviderID != expected.providerID || model.ModelID != expected.modelID ||
			model.NodeKind != generation.NodeKindImage || model.ProviderName == "" ||
			model.DisplayName == "" || model.BindingDisplayName == "" {
			t.Fatalf("models[%d] = %#v, want %+v", index, model, expected)
		}
	}

	protectedDir := t.TempDir()
	writeBrokenProviderFiles(t, protectedDir)
	protected := newTestService(t, nil, protectedDir)
	protectedResult, err := protected.ListImageEditModels(context.Background())
	if err != nil {
		t.Fatalf("protected ListImageEditModels err = %v", err)
	}
	if !protectedResult.ProtectedMode || protectedResult.Models == nil || len(protectedResult.Models) != 0 {
		t.Fatalf("protected ListImageEditModels = %#v", protectedResult)
	}
}

func writeBrokenProviderFiles(t *testing.T, dataDir string) {
	t.Helper()
	noErr(t, os.WriteFile(filepath.Join(dataDir, "providers.json"), []byte("{broken"), 0o600))
	noErr(t, os.WriteFile(filepath.Join(dataDir, "providers.json.bak"), []byte("not-json"), 0o600))
}

func TestExecuteImageAngleRejectsInvalidRequestsBeforeRemote(t *testing.T) {
	t.Parallel()
	service := newTestService(t, nil, t.TempDir())
	_, err := service.ExecuteImageAngle(context.Background(), generation.ImageAngleRequest{
		ProviderID: "missing", ModelID: "model", SourceBlobID: "blob", SourceWidth: 10, SourceHeight: 10,
		Azimuth: 10, Elevation: 0, Distance: "original",
	})
	if err == nil {
		t.Fatal("expected error for missing provider")
	}
	appErr, ok := platform.AsAppError(err)
	if !ok || appErr.Code != "provider_unavailable_reselect" || !errors.Is(err, generation.ErrProviderNotFound) {
		t.Fatalf("missing provider err = %v (%#v)", err, appErr)
	}
}
