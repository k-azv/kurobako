//go:build !windows

package cliinstall

import (
	"bytes"
	"context"
	"crypto/rand"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
)

const (
	macOSBinDir      = "/usr/local/bin"
	homebrewBinDir   = "/opt/homebrew/bin"
	linuxSystemBin   = "/usr/bin"
	macOSLinkPath    = macOSBinDir + "/" + CommandName
	osascriptPath    = "/usr/bin/osascript"
	osascriptCancel  = "User canceled"
	osascriptCode128 = "-128"
)

func DetectStatus(exePath string, isDev bool) Status {
	return DetectUnixStatus(runtime.GOOS, candidateLinks(runtime.GOOS), exePath, isDev)
}

func DetectUnixStatus(goos string, candidates []string, exePath string, isDev bool) Status {
	reason := DisableReason(goos, exePath, isDev)
	status := Status{
		Disabled:       reason != "",
		DisabledReason: reason,
	}
	expectedResolved := resolveExistingPath(exePath)
	firstValid := ""
	for _, linkPath := range candidates {
		info, err := os.Lstat(linkPath)
		if err != nil || info.Mode()&os.ModeSymlink == 0 {
			continue
		}
		if _, err := os.Stat(linkPath); err != nil {
			continue
		}
		if firstValid == "" {
			firstValid = linkPath
		}
		if expectedResolved != "" {
			if targetResolved := resolveExistingPath(linkPath); targetResolved == expectedResolved {
				status.Installed = true
				status.Path = linkPath
				return status
			}
		}
	}
	if firstValid != "" {
		status.Installed = true
		status.Path = firstValid
	}
	return status
}

func Install(ctx context.Context, exePath string, isDev bool) (Status, error) {
	if reason := DisableReason(runtime.GOOS, exePath, isDev); reason != "" {
		return DetectStatus(exePath, isDev), &Error{Code: CodeDisabled, Reason: reason}
	}
	linkPath, err := defaultInstallLinkPath(runtime.GOOS)
	if err != nil {
		return DetectStatus(exePath, isDev), &Error{Code: CodeFailed, Err: err}
	}
	err = InstallSymlink(linkPath, exePath)
	if err == nil {
		return DetectStatus(exePath, isDev), nil
	}
	var installErr *Error
	if errors.As(err, &installErr) && installErr.Code == CodeConflict {
		return DetectStatus(exePath, isDev), err
	}
	if runtime.GOOS == "darwin" {
		cancelled, elevErr := runMacOSElevatedInstall(ctx, exePath, linkPath)
		if cancelled {
			return DetectStatus(exePath, isDev), nil
		}
		if elevErr != nil {
			return DetectStatus(exePath, isDev), elevErr
		}
		return DetectStatus(exePath, isDev), nil
	}
	return DetectStatus(exePath, isDev), &Error{Code: CodeFailed, Path: linkPath, Err: err}
}

func InstallSymlink(linkPath, targetPath string) error {
	if !filepath.IsAbs(linkPath) || !filepath.IsAbs(targetPath) {
		return &Error{Code: CodeFailed, Path: linkPath, Err: errors.New("symlink paths must be absolute")}
	}
	if info, err := os.Lstat(linkPath); err == nil {
		if info.Mode()&os.ModeSymlink == 0 {
			return &Error{Code: CodeConflict, Path: linkPath}
		}
		if current, readErr := os.Readlink(linkPath); readErr == nil {
			if current == targetPath {
				return nil
			}
			resolvedCurrent := resolveExistingPath(linkPath)
			resolvedTarget := resolveExistingPath(targetPath)
			if resolvedCurrent != "" && resolvedTarget != "" && resolvedCurrent == resolvedTarget {
				return nil
			}
		}
	} else if !errors.Is(err, os.ErrNotExist) {
		return err
	}

	dir := filepath.Dir(linkPath)
	if err := os.MkdirAll(dir, 0o755); err != nil {
		return err
	}
	tmpPath := filepath.Join(dir, fmt.Sprintf(".%s.%s.tmp", filepath.Base(linkPath), rand.Text()))
	if err := os.Symlink(targetPath, tmpPath); err != nil {
		return err
	}
	if err := os.Rename(tmpPath, linkPath); err != nil {
		_ = os.Remove(tmpPath)
		return err
	}
	return nil
}

// runMacOSElevatedInstall invokes osascript to prompt for administrator privileges when
// /usr/local/bin is not writable by the current user. Stderr matching is required because osascript
// signals user cancellation with "User canceled" / AppleScript code "-128" and MacOSInstallScript
// reports pre-existing non-symlink collisions via macOSConflictSentinel (exit 42); without these
// checks, cancelling the SecurityAgent dialog is misreported as cli_install_failed and file
// collisions lose their cli_install_conflict classification.
// Script syntax is guarded by TestMacOSInstallScriptSyntax on darwin; manual SecurityAgent prompt
// check is tracked in docs/agents/test-invariants.md (exit condition: replaced by SMJobBless helper).
func runMacOSElevatedInstall(ctx context.Context, exePath, linkPath string) (cancelled bool, err error) {
	cmd := exec.CommandContext(ctx, osascriptPath, "-e", MacOSInstallScript, exePath, linkPath, filepath.Dir(linkPath))
	var stderr bytes.Buffer
	cmd.Stderr = &stderr
	if runErr := cmd.Run(); runErr != nil {
		msg := stderr.String()
		if strings.Contains(msg, osascriptCancel) || strings.Contains(msg, osascriptCode128) {
			return true, nil
		}
		if strings.Contains(msg, macOSConflictSentinel) {
			return false, &Error{Code: CodeConflict, Path: linkPath}
		}
		return false, &Error{Code: CodeFailed, Path: linkPath, Err: fmt.Errorf("%w: %s", runErr, strings.TrimSpace(msg))}
	}
	return false, nil
}

func defaultInstallLinkPath(goos string) (string, error) {
	if goos == "darwin" {
		return macOSLinkPath, nil
	}
	home, err := os.UserHomeDir()
	if err != nil {
		return "", err
	}
	return filepath.Join(home, ".local", "bin", CommandName), nil
}

func candidateLinks(goos string) []string {
	home, err := os.UserHomeDir()
	userLink := ""
	if err == nil && home != "" {
		userLink = filepath.Join(home, ".local", "bin", CommandName)
	}
	var out []string
	if goos == "darwin" {
		out = append(out, macOSLinkPath, filepath.Join(homebrewBinDir, CommandName))
	} else {
		out = append(out, filepath.Join(linuxSystemBin, CommandName), macOSLinkPath)
	}
	if userLink != "" {
		out = append(out, userLink)
	}
	return out
}

func resolveExistingPath(path string) string {
	if strings.TrimSpace(path) == "" {
		return ""
	}
	resolved, err := filepath.EvalSymlinks(path)
	if err != nil {
		return ""
	}
	abs, err := filepath.Abs(resolved)
	if err != nil {
		return filepath.Clean(resolved)
	}
	return filepath.Clean(abs)
}
