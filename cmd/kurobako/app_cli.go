package main

import (
	"context"
	"errors"
	"os"

	"github.com/egoist/mygo"
	"github.com/k-azv/kurobako/internal/cliinstall"
	"github.com/k-azv/kurobako/internal/platform"
)

func wireCLIInstallError(err error) error {
	if err == nil {
		return nil
	}
	var installErr *cliinstall.Error
	if errors.As(err, &installErr) {
		params := map[string]string{}
		if installErr.Path != "" {
			params["path"] = installErr.Path
		}
		if installErr.Reason != "" {
			params["reason"] = installErr.Reason
		}
		if len(params) == 0 {
			params = nil
		}
		return wireError(platform.WrapAppError(installErr.Code, params, err))
	}
	return wireError(platform.WrapAppError(cliinstall.CodeFailed, nil, err))
}

func (api *appAPI) GetCLIToolStatus(ctx context.Context) (cliinstall.Status, error) {
	if err := ctx.Err(); err != nil {
		return cliinstall.Status{}, wireError(err)
	}
	api.mu.Lock()
	defer api.mu.Unlock()
	exePath, err := os.Executable()
	if err != nil {
		return cliinstall.Status{}, wireCLIInstallError(err)
	}
	return cliinstall.DetectStatus(exePath, mygo.IsDev()), nil
}

func (api *appAPI) InstallCLITool(ctx context.Context) (cliinstall.Status, error) {
	if err := ctx.Err(); err != nil {
		return cliinstall.Status{}, wireError(err)
	}
	api.mu.Lock()
	defer api.mu.Unlock()
	exePath, err := os.Executable()
	if err != nil {
		return cliinstall.Status{}, wireCLIInstallError(err)
	}
	status, err := cliinstall.Install(ctx, exePath, mygo.IsDev())
	return status, wireCLIInstallError(err)
}
