//go:build ignore

// 重建安装包内嵌 models.dev 压缩快照：go generate ./internal/generation/llm
package main

import (
	"bytes"
	"compress/gzip"
	"context"
	"flag"
	"fmt"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"runtime"
	"time"

	"github.com/k-azv/kurobako/internal/generation/llm"
)

const (
	snapshotURL     = "https://models.dev/api.json"
	maxResponseSize = 64 << 20
)

func main() {
	url := flag.String("url", snapshotURL, "models.dev catalog URL")
	out := flag.String("out", "", "output gzip snapshot path (default: alongside models_dev.go)")
	flag.Parse()
	outputPath := *out
	if outputPath == "" {
		_, sourceFile, _, ok := runtime.Caller(0)
		if !ok {
			fmt.Fprintln(os.Stderr, "resolve generator source path")
			os.Exit(1)
		}
		outputPath = filepath.Join(filepath.Dir(sourceFile), "models_dev_snapshot.json.gz")
	}
	if err := run(*url, outputPath); err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
}

func run(url, outputPath string) error {
	ctx, cancel := context.WithTimeout(context.Background(), 60*time.Second)
	defer cancel()
	request, err := http.NewRequestWithContext(ctx, http.MethodGet, url, nil)
	if err != nil {
		return err
	}
	request.Header.Set("Accept", "application/json")
	response, err := http.DefaultClient.Do(request)
	if err != nil {
		return err
	}
	defer response.Body.Close()
	if response.StatusCode < http.StatusOK || response.StatusCode >= http.StatusMultipleChoices {
		return fmt.Errorf("models.dev status %d", response.StatusCode)
	}
	raw, err := io.ReadAll(io.LimitReader(response.Body, maxResponseSize))
	if err != nil {
		return err
	}
	compact, err := llm.CompactModelsDevRawJSON(raw)
	if err != nil {
		return err
	}
	var compressed bytes.Buffer
	writer, err := gzip.NewWriterLevel(&compressed, gzip.BestCompression)
	if err != nil {
		return err
	}
	if _, err := writer.Write(compact); err != nil {
		return err
	}
	if err := writer.Close(); err != nil {
		return err
	}
	if err := os.WriteFile(outputPath, compressed.Bytes(), 0o644); err != nil {
		return err
	}
	fmt.Fprintf(os.Stderr, "wrote %s (%d bytes uncompressed, %d bytes gzip)\n", outputPath, len(compact), compressed.Len())
	return nil
}
