package generation

import (
	"fmt"
	"os"
	"strings"
	"testing"

	"github.com/k-azv/kurobako/internal/asset"
)

func TestSafeTaskMessageRedactsAssetErrors(test *testing.T) {
	path := "/home/private/media/input.png"

	test.Run("io error", func(test *testing.T) {
		message := safeTaskMessage(fmt.Errorf("asset: inspect media %q: %w", path, os.ErrPermission))
		if message != "生成服务请求失败" {
			test.Fatalf("message = %q", message)
		}
		if strings.Contains(message, path) || strings.Contains(message, "asset:") {
			test.Fatalf("message leaked asset details: %q", message)
		}
	})

	test.Run("invalid media", func(test *testing.T) {
		message := safeTaskMessage(fmt.Errorf("asset: archive media %q: %w", path, asset.ErrInvalidMedia))
		if message != asset.ErrInvalidMedia.Error() {
			test.Fatalf("message = %q, want %q", message, asset.ErrInvalidMedia.Error())
		}
		if strings.Contains(message, path) {
			test.Fatalf("message leaked path: %q", message)
		}
	})
}
