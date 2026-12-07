package testkit

import (
	"bytes"
	"encoding/binary"
	"image"
	"image/color"
	"image/png"
	"os"
	"path/filepath"
	"testing"
)

// PNG encodes a minimal valid RGBA PNG of the given dimensions.
func PNG(w, h int) []byte {
	return PNGShade(w, h, 0)
}

// PNGShade encodes a minimal valid RGBA PNG filled with a deterministic pixel
// shade, useful when tests require distinct content hashes at identical sizes.
func PNGShade(w, h int, shade uint8) []byte {
	if w <= 0 || h <= 0 {
		panic("testkit.PNG: width and height must be positive")
	}
	img := image.NewRGBA(image.Rect(0, 0, w, h))
	if shade != 0 {
		c := color.RGBA{R: shade, G: shade, B: shade, A: 255}
		for y := range h {
			for x := range w {
				img.SetRGBA(x, y, c)
			}
		}
	}
	var buf bytes.Buffer
	if err := png.Encode(&buf, img); err != nil {
		panic("testkit.PNG: " + err.Error())
	}
	return buf.Bytes()
}

// WritePNG writes a valid w x h PNG into filepath.Join(dir, name) and returns
// its path. When dir is empty, t.TempDir() is used.
func WritePNG(t *testing.T, dir, name string, w, h int) string {
	t.Helper()
	if dir == "" {
		dir = t.TempDir()
	}
	path := filepath.Join(dir, name)
	if err := os.WriteFile(path, PNG(w, h), 0o600); err != nil {
		t.Fatalf("write png %s: %v", path, err)
	}
	return path
}

// MinimalWAV returns a minimal valid PCM 16-bit mono 8 kHz WAV clip (~100 ms)
// that passes both RIFF/WAVE sniffing and ffprobe duration checks without
// invoking external binaries.
func MinimalWAV() []byte {
	const (
		sampleRate    = 8000
		channels      = 1
		bitsPerSample = 16
		sampleCount   = 800
		dataSize      = sampleCount * channels * (bitsPerSample / 8)
		riffSize      = 36 + dataSize
		byteRate      = sampleRate * channels * (bitsPerSample / 8)
		blockAlign    = channels * (bitsPerSample / 8)
	)
	buf := make([]byte, 44+dataSize)
	copy(buf[0:4], "RIFF")
	binary.LittleEndian.PutUint32(buf[4:8], riffSize)
	copy(buf[8:12], "WAVE")
	copy(buf[12:16], "fmt ")
	binary.LittleEndian.PutUint32(buf[16:20], 16)
	binary.LittleEndian.PutUint16(buf[20:22], 1)
	binary.LittleEndian.PutUint16(buf[22:24], channels)
	binary.LittleEndian.PutUint32(buf[24:28], sampleRate)
	binary.LittleEndian.PutUint32(buf[28:32], byteRate)
	binary.LittleEndian.PutUint16(buf[32:34], blockAlign)
	binary.LittleEndian.PutUint16(buf[34:36], bitsPerSample)
	copy(buf[36:40], "data")
	binary.LittleEndian.PutUint32(buf[40:44], dataSize)
	return buf
}
