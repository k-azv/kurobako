//go:build windows

package main

import (
	"encoding/json"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"syscall"

	"github.com/k-azv/kurobako/internal/cliinstall"
	"github.com/k-azv/kurobako/internal/controlwire"
)

const (
	desktopExecutableName = "Kurobako.exe"
	detachedProcess       = 0x00000008
	createNewProcessGroup = 0x00000200
)

func handlePlatformArgs(args []string) (bool, int) {
	if len(args) == 0 {
		return true, launchDesktopDetached()
	}
	if args[0] == "--installer-user-path" {
		return true, handleInstallerUserPath(args[1:])
	}
	return false, 0
}

// launchDesktopDetached handles zero-argument invocation of the Windows companion bin/kurobako.exe
// (e.g. shortcut or Start menu). detachedProcess | createNewProcessGroup isolates Kurobako.exe from
// the companion console's lifetime and Ctrl+C group, and Release lets the companion exit immediately;
// without these flags, closing the console or pressing Ctrl+C terminates the GUI process or keeps
// the companion console resident waiting on the child handle.
// Guarded by GOOS=windows compilation (exit condition: companion wrapper replaced by a GUI launcher).
func launchDesktopDetached() int {
	exePath, err := os.Executable()
	if err != nil {
		return writeLaunchError(err.Error())
	}
	cliDir := cliinstall.WindowsCLIDirFromExe(exePath)
	desktopExe := filepath.Join(filepath.Dir(cliDir), desktopExecutableName)
	cmd := exec.Command(desktopExe)
	cmd.Dir = filepath.Dir(desktopExe)
	cmd.SysProcAttr = &syscall.SysProcAttr{
		CreationFlags: detachedProcess | createNewProcessGroup,
	}
	if err := cmd.Start(); err != nil {
		return writeLaunchError(fmt.Sprintf("Launch desktop executable %s: %v", desktopExe, err))
	}
	_ = cmd.Process.Release()
	return controlwire.ExitOK
}

func handleInstallerUserPath(args []string) int {
	if len(args) != 1 || (args[0] != "add" && args[0] != "remove") {
		_, _ = fmt.Fprintln(os.Stderr, "usage: kurobako --installer-user-path <add|remove>")
		return controlwire.ExitInvalidArgs
	}
	exePath, err := os.Executable()
	if err != nil {
		_, _ = fmt.Fprintf(os.Stderr, "resolve executable: %v\n", err)
		return 1
	}
	binDir := cliinstall.WindowsCLIDirFromExe(exePath)
	if args[0] == "add" {
		_, err = cliinstall.RegisterUserPath(binDir)
	} else {
		_, err = cliinstall.UnregisterUserPath(binDir)
	}
	if err != nil {
		_, _ = fmt.Fprintf(os.Stderr, "update HKCU\\Environment\\Path: %v\n", err)
		return 1
	}
	return controlwire.ExitOK
}

func writeLaunchError(message string) int {
	apiErr, _ := controlwire.ResolveError(controlwire.CodeInternalError, nil, nil, message, "")
	env := controlwire.ErrorEnvelope{
		Schema: controlwire.EnvelopeSchema,
		OK:     false,
		Error:  &apiErr,
	}
	raw, err := json.Marshal(env)
	if err == nil {
		_, _ = os.Stdout.Write(append(raw, '\n'))
	}
	return controlwire.ExitCodeForError(apiErr.Code)
}
