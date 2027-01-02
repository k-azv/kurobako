package control

import (
	"errors"
	"net/http"

	"github.com/k-azv/kurobako/internal/controlwire"
	"github.com/k-azv/kurobako/internal/generation"
	"github.com/k-azv/kurobako/internal/platform"
)

var ErrDesktopShuttingDown = errors.New("control: desktop shutting down")

func toWireError(err error) (controlwire.APIError, int) {
	if err == nil {
		return controlwire.ResolveError(controlwire.CodeInternalError, nil, nil, "", "")
	}
	if errors.Is(err, ErrDesktopShuttingDown) {
		return controlwire.ResolveError(controlwire.CodeDesktopShuttingDown, nil, nil, "", "")
	}
	if errors.Is(err, generation.ErrTaskEnginePaused) {
		return controlwire.ResolveError(controlwire.CodeTaskEnginePaused, nil, nil, "", "")
	}
	var maxBytesErr *http.MaxBytesError
	if errors.As(err, &maxBytesErr) {
		return controlwire.ResolveError(controlwire.CodeRequestTooLarge, nil, nil, "", "")
	}
	if appErr, ok := platform.AsAppError(err); ok {
		issues := make([]controlwire.ErrorIssue, len(appErr.Issues))
		for i, issue := range appErr.Issues {
			issues[i] = controlwire.ErrorIssue{
				Code:   issue.Code,
				Field:  issue.Field,
				Params: issue.Params,
			}
		}
		return controlwire.ResolveError(appErr.Code, appErr.Params, issues, "", "")
	}
	return controlwire.ResolveError(controlwire.CodeInternalError, nil, nil, "", "")
}
