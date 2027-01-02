//go:build windows

package cliinstall

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"syscall"
	"unsafe"

	"golang.org/x/sys/windows/registry"
)

const (
	userEnvSubKey        = "Environment"
	pathValueName        = "Path"
	hwndBroadcast        = 0xffff
	wmSettingChange      = 0x001a
	smtoAbortIfHung      = 0x0002
	broadcastTimeoutMS   = 1000
	windowsCompanionName = "kurobako.exe"
)

var (
	user32                  = syscall.NewLazyDLL("user32.dll")
	procSendMessageTimeoutW = user32.NewProc("SendMessageTimeoutW")
)

func DetectStatus(exePath string, isDev bool) Status {
	reason := DisableReason("windows", exePath, isDev)
	status := Status{
		Disabled:       reason != "",
		DisabledReason: reason,
	}
	binDir := WindowsCLIDirFromExe(exePath)
	cliPath := filepath.Join(binDir, windowsCompanionName)
	if info, err := os.Stat(cliPath); err != nil || info.IsDir() {
		return status
	}
	current, _, err := readPathInKey(registry.CURRENT_USER, userEnvSubKey, pathValueName)
	if err != nil {
		return status
	}
	want := normalizeWindowsDir(binDir)
	for _, part := range strings.Split(current, ";") {
		if normalizeWindowsDir(part) == want {
			status.Installed = true
			status.Path = cliPath
			return status
		}
	}
	return status
}

func Install(_ context.Context, exePath string, isDev bool) (Status, error) {
	if reason := DisableReason("windows", exePath, isDev); reason != "" {
		return DetectStatus(exePath, isDev), &Error{Code: CodeDisabled, Reason: reason}
	}
	binDir := WindowsCLIDirFromExe(exePath)
	if _, err := RegisterUserPath(binDir); err != nil {
		return DetectStatus(exePath, isDev), &Error{Code: CodeFailed, Path: binDir, Err: err}
	}
	return DetectStatus(exePath, isDev), nil
}

func RegisterUserPath(targetDir string) (bool, error) {
	changed, err := RegisterPathInKey(registry.CURRENT_USER, userEnvSubKey, pathValueName, targetDir, true)
	if err != nil || !changed {
		return changed, err
	}
	BroadcastEnvironmentChange()
	return true, nil
}

func UnregisterUserPath(targetDir string) (bool, error) {
	changed, err := RegisterPathInKey(registry.CURRENT_USER, userEnvSubKey, pathValueName, targetDir, false)
	if err != nil || !changed {
		return changed, err
	}
	BroadcastEnvironmentChange()
	return true, nil
}

func RegisterPathInKey(rootKey registry.Key, subKey, valueName, targetDir string, add bool) (bool, error) {
	key, _, err := registry.CreateKey(rootKey, subKey, registry.QUERY_VALUE|registry.SET_VALUE)
	if err != nil {
		return false, err
	}
	defer key.Close()

	current, valType, err := key.GetStringValue(valueName)
	if err != nil {
		if !errors.Is(err, registry.ErrNotExist) {
			return false, err
		}
		if !add {
			return false, nil
		}
		current = ""
		valType = registry.EXPAND_SZ
	}
	next, changed := UpdatePathValue(current, targetDir, add)
	if !changed {
		return false, nil
	}
	if valType == registry.SZ {
		return true, key.SetStringValue(valueName, next)
	}
	// Preserve REG_EXPAND_SZ (and upgrade unknown/new values to REG_EXPAND_SZ) so %VAR% entries expand properly.
	return true, key.SetExpandStringValue(valueName, next)
}

func readPathInKey(rootKey registry.Key, subKey, valueName string) (string, uint32, error) {
	key, err := registry.OpenKey(rootKey, subKey, registry.QUERY_VALUE)
	if err != nil {
		return "", 0, err
	}
	defer key.Close()
	return key.GetStringValue(valueName)
}

// BroadcastEnvironmentChange posts WM_SETTINGCHANGE ("Environment") to HWND_BROADCAST after
// updating HKCU\Environment\Path. Without this broadcast, Explorer and shells spawned from Explorer
// keep stale cached PATH entries until sign-out; without SMTO_ABORTIFHUNG and broadcastTimeoutMS
// (1000ms), any hung top-level window blocks the installer or settings page indefinitely.
// Guarded by GOOS=windows compilation (exit condition: Windows stops caching per-session environment
// blocks in Explorer).
func BroadcastEnvironmentChange() {
	envPtr, err := syscall.UTF16PtrFromString("Environment")
	if err != nil {
		return
	}
	var result uintptr
	_, _, _ = procSendMessageTimeoutW.Call(
		hwndBroadcast,
		wmSettingChange,
		0,
		uintptr(unsafe.Pointer(envPtr)),
		smtoAbortIfHung,
		broadcastTimeoutMS,
		uintptr(unsafe.Pointer(&result)),
	)
}

func normalizeWindowsDir(raw string) string {
	s := strings.TrimSpace(raw)
	if len(s) >= 2 && s[0] == '"' && s[len(s)-1] == '"' {
		s = strings.TrimSpace(s[1 : len(s)-1])
	}
	s = strings.ReplaceAll(s, "/", `\`)
	for len(s) > 1 && strings.HasSuffix(s, `\`) {
		// Preserve drive root like C:\.
		if len(s) == 3 && s[1] == ':' {
			break
		}
		s = s[:len(s)-1]
	}
	return strings.ToLower(s)
}

func cleanWindowsDirDisplay(raw string) string {
	s := strings.TrimSpace(raw)
	s = strings.ReplaceAll(s, "/", `\`)
	for len(s) > 1 && strings.HasSuffix(s, `\`) {
		if len(s) == 3 && s[1] == ':' {
			break
		}
		s = s[:len(s)-1]
	}
	return s
}

func UpdatePathValue(current, targetDir string, add bool) (string, bool) {
	want := normalizeWindowsDir(targetDir)
	if want == "" {
		return current, false
	}
	parts := strings.Split(current, ";")
	kept := make([]string, 0, len(parts)+1)
	seenTarget := false
	changed := false

	for _, part := range parts {
		if strings.TrimSpace(part) == "" {
			continue
		}
		if normalizeWindowsDir(part) == want {
			if add && !seenTarget {
				kept = append(kept, part)
				seenTarget = true
			} else {
				changed = true
			}
			continue
		}
		kept = append(kept, part)
	}
	if add && !seenTarget {
		kept = append(kept, cleanWindowsDirDisplay(targetDir))
		changed = true
	}
	if !changed {
		return current, false
	}
	return strings.Join(kept, ";"), true
}

func WindowsCLIDirFromExe(exePath string) string {
	normalized := strings.ReplaceAll(strings.TrimSpace(exePath), "/", `\`)
	lastSep := strings.LastIndexByte(normalized, '\\')
	if lastSep <= 0 {
		return `bin`
	}
	exeDir := normalized[:lastSep]
	parentSep := strings.LastIndexByte(exeDir, '\\')
	dirName := exeDir[parentSep+1:]
	if strings.EqualFold(dirName, "bin") {
		return exeDir
	}
	return exeDir + `\bin`
}
