package generation

import (
	"context"
	"errors"
	"io"
	"net/http"
	"slices"
	"strings"
	"time"

	"github.com/k-azv/kurobako/internal/platform"
)

func isValidImageResolution(resolution string) bool {
	switch resolution {
	case "1K", "2K", "4K":
		return true
	default:
		return false
	}
}

func selectImageEditDirectOutput(outcome SubmitOutcome) (*DirectOutput, error) {
	if outcome.Direct != nil {
		closeImageEditDirectItems(outcome.DirectItems, -1)
		return outcome.Direct, nil
	}
	if len(outcome.DirectItems) == 0 {
		return nil, platform.NewAppError("empty_image_output", nil)
	}
	first := outcome.DirectItems[0]
	if first.Error != nil {
		closeImageEditDirectItems(outcome.DirectItems, -1)
		return nil, first.Error
	}
	if first.Direct == nil {
		closeImageEditDirectItems(outcome.DirectItems, -1)
		return nil, platform.NewAppError("empty_image_output", nil)
	}
	closeImageEditDirectItems(outcome.DirectItems, 0)
	return first.Direct, nil
}

func closeImageEditDirectItems(items []DirectOutputItem, keepIndex int) {
	for index, item := range items {
		if index == keepIndex || item.Direct == nil || item.Direct.Body == nil {
			continue
		}
		_ = item.Direct.Body.Close()
	}
}

// readImageEditDirectOutput 统一读取同步直出产物：内联正文或经凭据隔离客户端在下载尝试超时内拉取 URL
func readImageEditDirectOutput(
	ctx context.Context,
	baseClient *http.Client,
	conn Connection,
	direct *DirectOutput,
	maxBytes int64,
	downloadTimeout time.Duration,
) ([]byte, string, error) {
	if direct == nil {
		return nil, "", platform.NewAppError("empty_image_output", nil)
	}
	if direct.Body != nil {
		defer direct.Body.Close()
		data, err := readImageEditBody(ctx, ctx, direct.Body, maxBytes)
		return data, direct.MIMEType, err
	}
	url := strings.TrimSpace(direct.URL)
	if url == "" {
		return nil, "", platform.NewAppError("empty_image_output", nil)
	}
	downloadCtx, cancel := context.WithTimeout(ctx, downloadTimeout)
	defer cancel()
	stream, err := fetchDirectOutputURL(downloadCtx, baseClient, conn, &PersistedDirectOutput{
		URL:              url,
		Name:             direct.Name,
		MIMEType:         direct.MIMEType,
		AllowedAuthHosts: slices.Clone(direct.AllowedAuthHosts),
	}, time.Now().UnixMilli())
	if err != nil {
		return nil, "", imageEditAppError(ctx, err)
	}
	if stream == nil || stream.Body == nil {
		return nil, "", platform.NewAppError("download_empty", nil)
	}
	defer stream.Body.Close()
	data, err := readImageEditBody(ctx, downloadCtx, stream.Body, maxBytes)
	if err != nil {
		return nil, "", err
	}
	return data, stream.MIMEType, nil
}

func readImageEditBody(parentCtx, streamCtx context.Context, body io.Reader, maxBytes int64) ([]byte, error) {
	data, err := io.ReadAll(io.LimitReader(body, maxBytes+1))
	if err != nil {
		switch {
		case parentCtx != nil && parentCtx.Err() != nil:
			return nil, imageEditErrorFor(parentCtx.Err())
		case streamCtx != nil && streamCtx.Err() != nil:
			return nil, imageEditErrorFor(streamCtx.Err())
		case errors.Is(err, context.DeadlineExceeded) || errors.Is(err, context.Canceled):
			return nil, imageEditErrorFor(err)
		default:
			return nil, platform.NewAppError("transport_error", nil)
		}
	}
	if int64(len(data)) > maxBytes {
		return nil, platform.NewAppError("response_too_large", nil)
	}
	if len(data) == 0 {
		return nil, platform.NewAppError("empty_image_output", nil)
	}
	return data, nil
}

func imageEditAppError(parentCtx context.Context, err error) error {
	if parentCtx != nil && parentCtx.Err() != nil {
		return imageEditErrorFor(parentCtx.Err())
	}
	if err == nil {
		return platform.NewAppError("request_failed", nil)
	}
	if appErr, ok := platform.AsAppError(err); ok {
		return appErr
	}
	var taskErr *TaskError
	if errors.As(err, &taskErr) && taskErr != nil && strings.TrimSpace(taskErr.Code) == "" {
		return platform.NewAppError("request_failed", taskErr.Params)
	}
	if errors.Is(err, platform.ErrLoopbackOnly) {
		return platform.NewAppError("loopback_blocked", nil)
	}
	return imageEditErrorFor(err)
}

func imageEditErrorFor(err error) error {
	if err == nil {
		return nil
	}
	appErr := toAppError(err)
	if appErr.Code == platform.CodeInternalError {
		return appErr
	}
	appErr.Err = err
	return appErr
}

func (service *Service) imageEditDownloadTimeout() time.Duration {
	if service == nil || service.tasks == nil {
		return 5 * time.Minute
	}
	return service.tasks.downloadAttemptTimeout()
}
