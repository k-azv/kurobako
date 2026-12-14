package asset

import (
	"errors"
	"strconv"
	"testing"

	"github.com/k-azv/kurobako/internal/platform"
)

func TestImageDimensionErrorCodes(t *testing.T) {
	t.Parallel()

	if err := validateImageDimensions(0, 10); err == nil || !errors.Is(err, ErrInvalidMedia) {
		t.Fatalf("invalid dimensions err = %v", err)
	} else if appErr, ok := platform.AsAppError(err); !ok || appErr.Code != "invalid_image_dimensions" {
		t.Fatalf("invalid dimensions code = %v", err)
	}

	if err := validateImageDimensions(maxImageDimension+1, 1); err == nil {
		t.Fatal("oversized side accepted")
	} else if appErr, ok := platform.AsAppError(err); !ok || appErr.Code != "image_dimensions_exceed_side" ||
		appErr.Params["maxSide"] != strconv.Itoa(maxImageDimension) {
		t.Fatalf("side limit err = %v", err)
	}

	if err := validateImageDimensions(maxImageDimension, maxImageDimension); err == nil {
		t.Fatal("oversized pixel count accepted")
	} else if appErr, ok := platform.AsAppError(err); !ok || appErr.Code != "image_dimensions_exceed_pixels" ||
		appErr.Params["maxPixels"] != strconv.FormatInt(maxImagePixels, 10) {
		t.Fatalf("pixel limit err = %v", err)
	}
}
