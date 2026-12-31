package generation_test

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"image"
	"image/color"
	"image/png"
	"io"
	"slices"
	"testing"

	"github.com/k-azv/kurobako/internal/asset"
	"github.com/k-azv/kurobako/internal/generation"
)

func runtimeTestMedia(slot int, kind, role string, data []byte) generation.MediaInput {
	return generation.MediaInput{
		SlotIndex: slot, Kind: kind, Role: role, Name: "input",
		Open: func(context.Context) (io.ReadCloser, error) {
			return io.NopCloser(bytes.NewReader(data)), nil
		},
	}
}

func runtimeTestText(slot int, text string) generation.MediaInput {
	return generation.MediaInput{SlotIndex: slot, Kind: generation.NodeKindText, Role: "reference", Text: text}
}

func runtimeTestPNG(t *testing.T) []byte {
	t.Helper()
	img := image.NewRGBA(image.Rect(0, 0, 2, 2))
	img.Set(0, 0, color.RGBA{R: 255, A: 255})
	var buffer bytes.Buffer
	if err := png.Encode(&buffer, img); err != nil {
		t.Fatal(err)
	}
	return buffer.Bytes()
}

func runtimeRef(slot int) asset.ArchivedPromptToken {
	return asset.NewArchivedRefToken(slot, "fallback")
}

func TestCompilePromptMediaLabelsAndTextBlocks(t *testing.T) {
	t.Parallel()
	inputs := []generation.MediaInput{
		runtimeTestMedia(0, generation.NodeKindImage, "first_frame", []byte("a")),
		runtimeTestText(1, "  inline script  "),
		runtimeTestMedia(2, generation.NodeKindImage, "reference", []byte("b")),
		runtimeTestMedia(3, generation.NodeKindVideo, "reference", []byte("c")),
		runtimeTestMedia(4, generation.NodeKindAudio, "reference", []byte("d")),
		runtimeTestText(5, "unreferenced one"),
		runtimeTestText(6, "unreferenced two"),
		runtimeTestMedia(7, generation.NodeKindImage, "last_frame", []byte("e")),
	}
	prompt := []asset.ArchivedPromptToken{
		asset.NewArchivedTextToken("  first="), runtimeRef(0),
		asset.NewArchivedTextToken("; last="), runtimeRef(7),
		asset.NewArchivedTextToken("; img="), runtimeRef(2),
		asset.NewArchivedTextToken("; vid="), runtimeRef(3),
		asset.NewArchivedTextToken("; aud="), runtimeRef(4),
		asset.NewArchivedTextToken("; txt="), runtimeRef(1), runtimeRef(1),
		asset.NewArchivedTextToken(";  "),
	}
	formatLabel := func(input generation.MediaInput, number int) string {
		return fmt.Sprintf("{{%s %d}}", input.Kind, number)
	}
	compiled, err := generation.CompilePromptWithLabels(prompt, inputs, formatLabel)
	if err != nil {
		t.Fatal(err)
	}
	want := "first={{image 1}}; last={{image 3}}; img={{image 2}}; vid={{video 1}}; aud={{audio 1}}; txt={{text 1}}{{text 1}};\n\n{{text 1}}\ninline script\n\n{{text 2}}\nunreferenced one\n\n{{text 3}}\nunreferenced two"
	if compiled != want {
		t.Fatalf("CompilePromptWithLabels = %q, want %q", compiled, want)
	}
	if compiled, err := generation.CompilePromptWithLabels(nil, []generation.MediaInput{runtimeTestText(0, "only text")}, formatLabel); err != nil || compiled != "{{text 1}}\nonly text" {
		t.Fatalf("text-only compile = %q, %v", compiled, err)
	}
}

func TestCompilePromptRejectsUnsupportedAndMissingRefs(t *testing.T) {
	t.Parallel()
	formatLabel := func(input generation.MediaInput, number int) string {
		return fmt.Sprintf("{{%s %d}}", input.Kind, number)
	}
	check := func(prompt []asset.ArchivedPromptToken, inputs []generation.MediaInput, wantCode string, wantParam string) {
		t.Helper()
		_, err := generation.CompilePromptWithLabels(prompt, inputs, formatLabel)
		assertParamFailureNotSent(t, err, wantCode)
		var taskErr *generation.TaskError
		if !errors.As(err, &taskErr) || taskErr.Code != wantCode || (wantParam != "" && taskErr.Params["slotIndex"] != wantParam) {
			t.Fatalf("err = %#v, want code %s param %s", err, wantCode, wantParam)
		}
	}
	check([]asset.ArchivedPromptToken{{Type: asset.ArchivedPromptTokenTypeRef}}, nil, "prompt_ref_slot_missing", "")
	check([]asset.ArchivedPromptToken{runtimeRef(9)}, nil, "prompt_ref_input_missing", "9")
	check([]asset.ArchivedPromptToken{runtimeRef(0)}, []generation.MediaInput{runtimeTestMedia(0, "document", "reference", nil)}, "prompt_ref_unsupported_model", "")
}

func TestCompileTextPromptInlineAndMediaRejection(t *testing.T) {
	t.Parallel()
	inputs := []generation.MediaInput{
		runtimeTestText(0, " upstream "),
		runtimeTestMedia(1, generation.NodeKindImage, "reference", []byte("x")),
		runtimeTestText(2, "tail"),
	}
	compiled, err := generation.CompileTextPrompt([]asset.ArchivedPromptToken{
		asset.NewArchivedTextToken("script "), runtimeRef(0),
	}, inputs)
	if err != nil || compiled != "script upstream\ntail" {
		t.Fatalf("CompileTextPrompt = %q, %v", compiled, err)
	}
	_, err = generation.CompileTextPrompt([]asset.ArchivedPromptToken{runtimeRef(1)}, inputs)
	assertParamFailureNotSent(t, err, "media ref in text prompt")
	var taskErr *generation.TaskError
	if !errors.As(err, &taskErr) || taskErr.Code != "prompt_ref_unsupported_model" {
		t.Fatalf("media ref err = %#v", err)
	}
}

func TestSniffMediaMIMEAndReadMediaInput(t *testing.T) {
	t.Parallel()
	pngBytes := runtimeTestPNG(t)
	sniffCases := []struct {
		name string
		data []byte
		want string
	}{
		{"a.png", pngBytes, "image/png"},
		{"a.bin", []byte("\x00\x00\x00\x18ftypisom\x00\x00\x02\x00isomiso2"), "video/mp4"},
		{"a.bin", []byte("RIFF\x24\x00\x00\x00WAVEfmt "), "audio/wav"},
		{"a.bin", []byte("GIF89a....."), "image/gif"},
		{"a.bin", []byte("RIFF\x00\x00\x00\x00WEBPVP8 "), "image/webp"},
		{"a.bin", []byte("fLaC\x00\x00\x00\x01"), "audio/flac"},
		{"a.bin", []byte("OggS\x00\x02"), "audio/ogg"},
		{"a.bin", []byte("ID3\x04\x00"), "audio/mpeg"},
		{"photo.jpg", []byte("not-really-jpeg"), "image/jpeg"},
		{"unknown.bin", []byte("plain text"), ""},
	}
	for _, tc := range sniffCases {
		if got := generation.SniffMediaMIME(tc.data, tc.name); got != tc.want {
			t.Fatalf("SniffMediaMIME(%q, %q) = %q, want %q", tc.data, tc.name, got, tc.want)
		}
	}
	data, mimeType, err := generation.ReadMediaInput(context.Background(), runtimeTestMedia(0, generation.NodeKindImage, "reference", pngBytes), 1<<20)
	if err != nil || mimeType != "image/png" || !bytes.Equal(data, pngBytes) {
		t.Fatalf("ReadMediaInput = %d bytes %q, %v", len(data), mimeType, err)
	}
	jpegInput := runtimeTestMedia(0, generation.NodeKindImage, "reference", []byte("not-really-jpeg"))
	jpegInput.Name = "photo.jpg"
	data, mimeType, err = generation.ReadMediaInput(context.Background(), jpegInput, 1<<20)
	if err != nil || mimeType != "image/jpeg" || string(data) != "not-really-jpeg" {
		t.Fatalf("ReadMediaInput extension fallback = %d %q, %v", len(data), mimeType, err)
	}

	checkCode := func(input generation.MediaInput, maxBytes int64, want string) {
		t.Helper()
		_, _, err := generation.ReadMediaInput(context.Background(), input, maxBytes)
		assertParamFailureNotSent(t, err, want)
		var taskErr *generation.TaskError
		if !errors.As(err, &taskErr) || taskErr.Code != want {
			t.Fatalf("err = %#v, want code %s", err, want)
		}
	}
	checkCode(generation.MediaInput{Kind: generation.NodeKindImage}, 1<<20, "input_unreadable")
	checkCode(generation.MediaInput{Kind: generation.NodeKindImage, Open: func(context.Context) (io.ReadCloser, error) {
		return nil, errors.New("disk")
	}}, 1<<20, "input_unreadable")
	checkCode(runtimeTestMedia(0, generation.NodeKindImage, "reference", nil), 1<<20, "input_empty")
	checkCode(runtimeTestMedia(0, generation.NodeKindImage, "reference", pngBytes), 2, "input_too_large")
	checkCode(runtimeTestMedia(0, generation.NodeKindImage, "reference", []byte("plain text")), 1<<20, "input_format_unsupported")
	checkCode(runtimeTestMedia(0, generation.NodeKindVideo, "reference", pngBytes), 1<<20, "input_format_unsupported")
	if got := slices.Clone(pngBytes[:8]); !bytes.HasPrefix(got, []byte("\x89PNG\r\n\x1a\n")) {
		t.Fatal("test png helper invalid")
	}
}
