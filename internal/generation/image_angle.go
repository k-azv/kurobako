package generation

import (
	"fmt"
	"strings"
	"unicode/utf8"

	"github.com/k-azv/kurobako/internal/platform"
)

const (
	ImageAngleMinAzimuth          = -180
	ImageAngleMaxAzimuth          = 180
	ImageAngleMinElevation        = -60
	ImageAngleMaxElevation        = 60
	ImageAngleExtraPromptMaxRunes = 4000
)

type ImageAngleDistance string

const (
	ImageAngleDistanceCloseUp     ImageAngleDistance = "close_up"
	ImageAngleDistanceMediumClose ImageAngleDistance = "medium_close"
	ImageAngleDistanceOriginal    ImageAngleDistance = "original"
	ImageAngleDistanceWide        ImageAngleDistance = "wide"
	ImageAngleDistanceExtremeWide ImageAngleDistance = "extreme_wide"
)

func validImageAngleDistance(distance string) bool {
	switch ImageAngleDistance(distance) {
	case ImageAngleDistanceCloseUp, ImageAngleDistanceMediumClose, ImageAngleDistanceOriginal,
		ImageAngleDistanceWide, ImageAngleDistanceExtremeWide:
		return true
	default:
		return false
	}
}

func NormalizeImageAngleExtraPrompt(extraPrompt string) string {
	return strings.TrimSpace(extraPrompt)
}

// ValidateImageAngleParams 是视角参数范围、枚举、补充说明上限与非空改动守卫的唯一权威校验
func ValidateImageAngleParams(azimuth, elevation int, distance, extraPrompt string) error {
	trimmedExtra := NormalizeImageAngleExtraPrompt(extraPrompt)
	if azimuth < ImageAngleMinAzimuth || azimuth > ImageAngleMaxAzimuth ||
		elevation < ImageAngleMinElevation || elevation > ImageAngleMaxElevation ||
		!validImageAngleDistance(distance) ||
		utf8.RuneCountInString(trimmedExtra) > ImageAngleExtraPromptMaxRunes {
		return platform.NewAppError("invalid_derivation_params", nil)
	}
	if azimuth == 0 && elevation == 0 && distance == string(ImageAngleDistanceOriginal) && trimmedExtra == "" {
		return platform.NewAppError("invalid_derivation_params", nil)
	}
	return nil
}

func ImageAngleResolutionForSize(width, height int) string {
	area := int64(width) * int64(height)
	switch {
	case area <= 1_500_000:
		return "1K"
	case area <= 4_500_000:
		return "2K"
	default:
		return "4K"
	}
}

func imageAngleAzimuthView(azimuth int) (motion, view string) {
	switch {
	case azimuth == 0:
		return "holding the camera directly in front", "a straight-on front view"
	case azimuth == 180 || azimuth == -180:
		return "orbiting a full half-turn to behind the subject", "a full back view (180 degrees behind the subject)"
	}
	side := "right"
	abs := azimuth
	if azimuth < 0 {
		side = "left"
		abs = -azimuth
	}
	switch {
	case abs <= 22:
		return "orbiting to the " + side + " of the subject", "a slight " + side + "-front view"
	case abs <= 67:
		return "orbiting to the " + side + " of the subject", "a " + side + " front three-quarter view"
	case abs <= 112:
		return "orbiting to the " + side + " of the subject", "a " + side + " side profile view"
	case abs <= 157:
		return "orbiting to the " + side + " of the subject", "a " + side + " rear three-quarter view"
	default:
		return "orbiting to the " + side + " of the subject", "a " + side + " near-back view"
	}
}

func imageAngleElevationView(elevation int) (motion, view string) {
	switch {
	case elevation == 0:
		return "keeping the camera at the subject's eye level", "an eye-level view"
	case elevation > 0:
		switch {
		case elevation <= 15:
			return "raising the camera slightly above eye level and looking down", "a slight high-angle view"
		case elevation <= 40:
			return "raising the camera above the subject and looking down", "a high-angle view looking down at the subject"
		default:
			return "raising the camera high above and looking steeply down", "a bird's-eye view looking steeply down"
		}
	default:
		switch {
		case elevation >= -15:
			return "lowering the camera slightly below eye level and looking up", "a slight low-angle view"
		case elevation >= -40:
			return "lowering the camera below the subject and looking up", "a low-angle view looking up at the subject"
		default:
			return "lowering the camera far below and looking steeply up", "a strong low-angle worm's-eye view looking up"
		}
	}
}

func imageAngleShotDistanceText(distance string) string {
	switch ImageAngleDistance(distance) {
	case ImageAngleDistanceCloseUp:
		return "Change to an extreme close-up / close-up shot, filling the frame with the subject's key details while keeping the subject recognizable."
	case ImageAngleDistanceMediumClose:
		return "Change to a medium close-up shot, framing the subject closer than the original while keeping the upper body readable."
	case ImageAngleDistanceWide:
		return "Change to a wide full-body / environmental shot, showing the subject's full body together with more of the surrounding environment."
	case ImageAngleDistanceExtremeWide:
		return "Change to an extreme wide establishing shot, placing the subject within a broad view of the surrounding environment."
	default:
		return "Keep the original shot scale, framing distance, and composition scale unchanged; do not zoom in or out."
	}
}

// CompileImageAnglePrompt 确定性编译与界面语言无关的英文结构化机位编辑骨架，原样追加裁剪空白后的补充说明
func CompileImageAnglePrompt(azimuth, elevation int, distance, extraPrompt string) string {
	azimuthMotion, azimuthView := imageAngleAzimuthView(azimuth)
	elevationMotion, elevationView := imageAngleElevationView(elevation)
	var builder strings.Builder
	builder.WriteString("[Camera Angle Edit]\n")
	builder.WriteString("Re-render the scene from a new camera viewpoint while keeping the subject from the source image consistent: preserve the subject's identity, appearance, facial features, body proportions, hairstyle, clothing, accessories, materials, props, background, composition elements, environment, lighting, and visual art style.\n\n")
	builder.WriteString("[Camera Azimuth]\n")
	fmt.Fprintf(&builder,
		"Orbit the camera around the subject by %d degrees horizontally, %s (0 degrees is a straight-on front view; positive values orbit to the right, negative values orbit to the left). The resulting view is %s.\n\n",
		azimuth, azimuthMotion, azimuthView)
	builder.WriteString("[Camera Elevation]\n")
	fmt.Fprintf(&builder,
		"Set the camera elevation to %d degrees, %s (0 degrees is eye level; positive values look down from above, negative values look up from below). The resulting view is %s.\n\n",
		elevation, elevationMotion, elevationView)
	builder.WriteString("[Shot Distance]\n")
	builder.WriteString(imageAngleShotDistanceText(distance))
	builder.WriteString("\n\n[Newly Visible Surfaces]\n")
	builder.WriteString("Physically and plausibly reconstruct every surface newly revealed by the changed camera angle, including exposed sides, back, top, bottom, and previously occluded areas, matching the subject's anatomy, geometry, materials, lighting, shadows, and perspective; do not leave holes, duplicated features, or inconsistent details.")
	if extra := NormalizeImageAngleExtraPrompt(extraPrompt); extra != "" {
		builder.WriteString("\n\n[Additional User Instructions]\n")
		builder.WriteString(extra)
	}
	return builder.String()
}
