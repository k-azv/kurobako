package cliinstall

import (
	"fmt"
	"strings"
)

const (
	CommandName = "kurobako"

	CodeConflict = "cli_install_conflict"
	CodeDisabled = "cli_install_disabled"
	CodeFailed   = "cli_install_failed"

	DisabledDev            = "dev"
	DisabledReadOnlyVolume = "readonly_volume"
	DisabledTranslocated   = "translocated"

	// MacOSInstallScript 通过 on run argv 与 quoted form of 防止路径含空格或单引号注入，
	// 并在提权执行前拒绝覆盖非符号链接的外部文件（退出码 42 + 哨兵标记）
	MacOSInstallScript = `on run argv
	set srcPath to quoted form of item 1 of argv
	set dstPath to quoted form of item 2 of argv
	set binDir to quoted form of item 3 of argv
	do shell script "if [ -e " & dstPath & " ] && [ ! -L " & dstPath & " ]; then echo __KUROBAKO_CLI_CONFLICT__ >&2; exit 42; fi; mkdir -p " & binDir & " && ln -sfn " & srcPath & " " & dstPath with administrator privileges
end run`
)

const macOSConflictSentinel = "__KUROBAKO_CLI_CONFLICT__"

type Status struct {
	Installed      bool   `json:"installed"`
	Path           string `json:"path,omitempty"`
	Disabled       bool   `json:"disabled,omitempty"`
	DisabledReason string `json:"disabled_reason,omitempty"`
}

type Error struct {
	Code   string
	Path   string
	Reason string
	Err    error
}

func (e *Error) Error() string {
	switch {
	case e.Err != nil && e.Path != "":
		return fmt.Sprintf("%s (%s): %v", e.Code, e.Path, e.Err)
	case e.Err != nil:
		return fmt.Sprintf("%s: %v", e.Code, e.Err)
	case e.Path != "":
		return fmt.Sprintf("%s (%s)", e.Code, e.Path)
	case e.Reason != "":
		return fmt.Sprintf("%s (%s)", e.Code, e.Reason)
	default:
		return e.Code
	}
}

func (e *Error) Unwrap() error { return e.Err }

func DisableReason(goos, exePath string, isDev bool) string {
	return disableReasonWithMountCheck(goos, exePath, isDev, isReadOnlyMount)
}

func disableReasonWithMountCheck(goos, exePath string, isDev bool, readOnlyFn func(string) bool) string {
	if isDev {
		return DisabledDev
	}
	if goos == "darwin" {
		if strings.Contains(exePath, "/AppTranslocation/") {
			return DisabledTranslocated
		}
		if strings.HasPrefix(exePath, "/Volumes/") && readOnlyFn != nil && readOnlyFn(exePath) {
			return DisabledReadOnlyVolume
		}
	}
	return ""
}
