package platform_test

import (
	"encoding/json"
	"errors"
	"fmt"
	"strings"
	"testing"

	"github.com/k-azv/kurobako/internal/platform"
)

func TestAppErrorEncodingAndSentinelCompatibility(t *testing.T) {
	t.Parallel()

	sentinel := platform.NewAppError("node_not_found", nil)
	wrapped := platform.WrapAppError("provider_locked_update", map[string]string{"role": "first_frame"}, sentinel)
	if !errors.Is(wrapped, sentinel) {
		t.Fatal("wrapped AppError lost errors.Is sentinel identity")
	}
	fmtWrapped := fmt.Errorf("detail: %w", sentinel)
	if !errors.Is(fmtWrapped, sentinel) {
		t.Fatal("fmt.Errorf wrapper lost errors.Is sentinel identity")
	}
	if got := platform.EncodeAppError(fmtWrapped); got != `kurobako_err:{"code":"node_not_found"}` {
		t.Fatalf("fmt-wrapped encoding = %q", got)
	}

	appErr, ok := platform.AsAppError(wrapped)
	if !ok || appErr.Code != "provider_locked_update" || appErr.Params["role"] != "first_frame" {
		t.Fatalf("AsAppError = %#v, %v", appErr, ok)
	}
	encoded := platform.EncodeAppError(wrapped)
	if encoded != `kurobako_err:{"code":"provider_locked_update","params":{"role":"first_frame"}}` {
		t.Fatalf("encoded = %q", encoded)
	}
	if strings.HasPrefix(encoded, "{") || !strings.HasPrefix(encoded, platform.AppErrorPrefix) {
		t.Fatalf("encoded prefix = %q", encoded)
	}

	loopback := platform.EncodeAppError(platform.ErrLoopbackOnly)
	if loopback != `kurobako_err:{"code":"remote_loopback_only"}` {
		t.Fatalf("loopback encoding = %q", loopback)
	}
}

func TestEncodeAppErrorValidationIssuesAndInternalFallback(t *testing.T) {
	t.Parallel()

	validation := platform.NewValidationAppError([]platform.ErrorIssue{
		{Code: "prompt_required", Field: "prompt"},
		{Code: "reference_kind_limit_exceeded", Field: "references", Params: map[string]string{"kind": "image", "max": "2"}},
	})
	encoded := platform.EncodeAppError(validation)
	if !strings.HasPrefix(encoded, platform.AppErrorPrefix) {
		t.Fatalf("validation encoding = %q", encoded)
	}
	var decoded struct {
		Code   string                `json:"code"`
		Params map[string]string     `json:"params"`
		Issues []platform.ErrorIssue `json:"issues"`
	}
	if err := json.Unmarshal([]byte(strings.TrimPrefix(encoded, platform.AppErrorPrefix)), &decoded); err != nil {
		t.Fatalf("decode validation payload: %v", err)
	}
	if decoded.Code != "config_validation_failed" || len(decoded.Issues) != 2 ||
		decoded.Issues[0].Code != "prompt_required" || decoded.Issues[1].Field != "references" ||
		decoded.Issues[1].Params["max"] != "2" {
		t.Fatalf("decoded validation = %#v", decoded)
	}

	secret := errors.New("sqlite: disk I/O secret-stack")
	internal := platform.EncodeAppError(secret)
	if internal != `kurobako_err:{"code":"internal_error"}` {
		t.Fatalf("internal encoding = %q", internal)
	}
	if strings.Contains(internal, "secret-stack") || strings.Contains(internal, "sqlite") {
		t.Fatalf("internal encoding leaked technical text: %q", internal)
	}
	if got := platform.EncodeAppError(nil); got != `kurobako_err:{"code":"internal_error"}` {
		t.Fatalf("nil encoding = %q", got)
	}
}

func TestWireErrorPreservesIdentityAndEncodesTransport(t *testing.T) {
	t.Parallel()

	if platform.WireError(nil) != nil {
		t.Fatal("WireError(nil) must stay nil")
	}
	sentinel := platform.NewAppError("asset_not_found", nil)
	wrapped := platform.WrapAppError("restore_media_deleted", nil, sentinel)
	wired := platform.WireError(wrapped)
	if !errors.Is(wired, sentinel) {
		t.Fatal("WireError lost errors.Is compatibility")
	}
	if !strings.HasPrefix(wired.Error(), platform.AppErrorPrefix) ||
		wired.Error() != `kurobako_err:{"code":"restore_media_deleted"}` {
		t.Fatalf("wired error = %q", wired.Error())
	}
	if again := platform.WireError(wired); again != wired {
		t.Fatal("WireError double-wrapped an already wired error")
	}

	secret := errors.New("x509: certificate secret")
	wiredInternal := platform.WireError(secret)
	if wiredInternal.Error() != `kurobako_err:{"code":"internal_error"}` ||
		strings.Contains(wiredInternal.Error(), "secret") {
		t.Fatalf("wired internal = %q", wiredInternal.Error())
	}
	if !errors.Is(wiredInternal, secret) {
		t.Fatal("wired internal lost underlying cause for server diagnostics")
	}
}
