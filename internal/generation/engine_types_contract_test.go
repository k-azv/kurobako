package generation_test

import (
	"encoding/json"
	"strings"
	"testing"
	"time"

	"github.com/k-azv/kurobako/internal/generation"
)

func TestErrorDispositionOrderingAndTaskErrorJSON(t *testing.T) {
	t.Parallel()
	dispositions := []generation.ErrorDisposition{
		generation.FailureUnknown, generation.FailureNotSent, generation.FailureRejected,
		generation.FailureFileExpired, generation.FailureDirectURLExpired,
	}
	if dispositions[0] != 0 {
		t.Fatalf("FailureUnknown = %d, want zero value", dispositions[0])
	}
	seen := map[generation.ErrorDisposition]bool{}
	for _, disposition := range dispositions {
		if seen[disposition] {
			t.Fatalf("duplicate disposition %d", disposition)
		}
		seen[disposition] = true
	}
	taskErr := generation.TaskError{
		Code: "uploaded_file_expired", Params: map[string]string{"uploaded_ref": "mm_file://1"},
		Retryable: false, Disposition: generation.FailureFileExpired, RetryAfter: 12 * time.Second,
	}
	encoded, err := json.Marshal(taskErr)
	if err != nil {
		t.Fatal(err)
	}
	text := string(encoded)
	for _, forbidden := range []string{"Disposition", "disposition", "RetryAfter", "retry_after", "12000000000"} {
		if strings.Contains(text, forbidden) {
			t.Fatalf("TaskError JSON leaked %s: %s", forbidden, text)
		}
	}
	var decoded generation.TaskError
	if err := json.Unmarshal(encoded, &decoded); err != nil {
		t.Fatal(err)
	}
	if decoded.Code != taskErr.Code || decoded.Retryable || decoded.Disposition != generation.FailureUnknown || decoded.RetryAfter != 0 {
		t.Fatalf("decoded TaskError = %+v", decoded)
	}
	if taskErr.Error() != "uploaded_file_expired" {
		t.Fatalf("TaskError.Error() = %q", taskErr.Error())
	}
	var nilErr *generation.TaskError
	if nilErr.Error() != "" {
		t.Fatalf("nil TaskError.Error() = %q", nilErr.Error())
	}
}

func TestConnectionFingerprintIsStableRedactedAndLengthPrefixed(t *testing.T) {
	t.Parallel()
	base := generation.Connection{BaseURL: "https://api.example.com/v1", APIKey: "super-secret-key"}
	fingerprint := base.Fingerprint()
	if len(fingerprint) != 64 {
		t.Fatalf("fingerprint length = %d, want 64 hex chars", len(fingerprint))
	}
	if strings.Contains(fingerprint, base.APIKey) || strings.Contains(fingerprint, "api.example.com") {
		t.Fatalf("fingerprint leaked raw input: %s", fingerprint)
	}
	if again := base.Fingerprint(); again != fingerprint {
		t.Fatalf("fingerprint unstable: %q vs %q", again, fingerprint)
	}
	normalized := generation.Connection{BaseURL: "  https://api.example.com/v1/ ", APIKey: "super-secret-key"}
	if normalized.Fingerprint() != fingerprint {
		t.Fatal("fingerprint should normalize surrounding whitespace and trailing slash")
	}
	if otherKey := (generation.Connection{BaseURL: base.BaseURL, APIKey: "different-api-key"}).Fingerprint(); otherKey == fingerprint {
		t.Fatal("different API keys must differ")
	}
	if otherURL := (generation.Connection{BaseURL: "https://api.example.com/v2", APIKey: base.APIKey}).Fingerprint(); otherURL == fingerprint {
		t.Fatal("different base URLs must differ")
	}
	left := (generation.Connection{BaseURL: "http://ab", APIKey: "c"}).Fingerprint()
	right := (generation.Connection{BaseURL: "http://a", APIKey: "bc"}).Fingerprint()
	if left == right {
		t.Fatal("length prefix must distinguish concatenation collisions")
	}
}
