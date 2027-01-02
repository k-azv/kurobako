package cli

import (
	"context"
	"errors"
	"fmt"
	"io"
	"os"
	"strings"
	"time"

	"github.com/k-azv/kurobako/internal/controlwire"
)

type Options struct {
	Version     string
	AppName     string
	Stdout      io.Writer
	Stderr      io.Writer
	Cwd         string
	RetryWindow time.Duration
	RetryDelay  time.Duration
}

func DefaultCommands() []*CommandSpec {
	commands := []*CommandSpec{
		statusCommand(),
		nodeSubmitCommand(),
	}
	commands = append(commands, assetCommands()...)
	commands = append(commands, libraryCommands()...)
	commands = append(commands, projectCommands()...)
	commands = append(commands, modelCommands()...)
	commands = append(commands, taskCommands()...)
	commands = append(commands, canvasCommands()...)
	commands = append(commands, nodeCommands()...)
	commands = append(commands, nodeUpdateCommand())
	commands = append(commands, nodeRefCommands()...)
	commands = append(commands, metaCommands()...)
	return commands
}

func Run(ctx context.Context, argv []string, opts Options) int {
	stdout := opts.Stdout
	if stdout == nil {
		stdout = os.Stdout
	}
	stderr := opts.Stderr
	if stderr == nil {
		stderr = os.Stderr
	}
	version := strings.TrimSpace(opts.Version)
	if version == "" {
		version = "dev"
	}
	cwd := strings.TrimSpace(opts.Cwd)
	if cwd == "" {
		if wd, err := os.Getwd(); err == nil {
			cwd = wd
		}
	}
	debugEnabled := hasDebugFlag(argv)
	debugLog := func(format string, args ...any) {
		if debugEnabled {
			_, _ = fmt.Fprintf(stderr, "[kurobako] "+format+"\n", args...)
		}
	}

	specs := DefaultCommands()
	parsed, pErr := parseCommand(specs, argv, cwd)
	if pErr != nil {
		apiErr, _ := controlwire.ResolveError(pErr.code, nil, nil, pErr.msg, pErr.hint)
		_ = writeError(stdout, containsPrettyFlag(argv), apiErr)
		return controlwire.ExitCodeForError(apiErr.Code)
	}
	if parsed.showVer {
		_, _ = fmt.Fprintf(stdout, "kurobako %s\n", version)
		return controlwire.ExitOK
	}
	if parsed.showHelp {
		_, _ = io.WriteString(stdout, RenderHelp(specs, parsed.helpPath, version))
		return controlwire.ExitOK
	}

	var dataDir string
	var client *Client
	if !parsed.cmd.Offline {
		var err error
		dataDir, err = controlwire.ResolveDataDirFrom(parsed.dataDir, opts.AppName, cwd)
		if err != nil {
			apiErr, _ := controlwire.ResolveError(controlwire.CodeInvalidArgs, nil, nil, err.Error(), "")
			_ = writeError(stdout, parsed.pretty, apiErr)
			return controlwire.ExitInvalidArgs
		}
		if parsed.debug {
			debugLog("command=%s data_dir=%s", strings.Join(parsed.cmd.Path, " "), dataDir)
		}
		var logFn func(string, ...any)
		if parsed.debug {
			logFn = debugLog
		}
		client = &Client{
			DataDir:     dataDir,
			RetryWindow: opts.RetryWindow,
			RetryDelay:  opts.RetryDelay,
			DebugLog:    logFn,
		}
	} else if parsed.debug {
		debugLog("command=%s offline=true", strings.Join(parsed.cmd.Path, " "))
	}

	inv := &Invocation{
		Command: parsed.cmd,
		Args:    parsed.args,
		Flags:   parsed.flags,
		DataDir: dataDir,
		Pretty:  parsed.pretty,
		Debug:   parsed.debug,
		Cwd:     cwd,
		Stdout:  stdout,
		Stderr:  stderr,
		Version: version,
		Client:  client,
	}

	data, warnings, err := parsed.cmd.Run(ctx, inv)
	if err != nil {
		var cliErr *APIError
		if errors.As(err, &cliErr) {
			_ = writeErrorWithData(stdout, parsed.pretty, cliErr.Payload, cliErr.Data)
			return controlwire.ExitCodeForError(cliErr.Payload.Code)
		}
		apiErr, _ := controlwire.ResolveError(controlwire.CodeInternalError, nil, nil, err.Error(), "")
		_ = writeError(stdout, parsed.pretty, apiErr)
		return controlwire.ExitCodeForError(apiErr.Code)
	}
	if parsed.cmd.RawOutput {
		return controlwire.ExitOK
	}
	_ = writeOK(stdout, parsed.pretty, data, warnings)
	return controlwire.ExitOK
}

func containsPrettyFlag(argv []string) bool {
	for _, arg := range argv {
		if arg == "--" {
			break
		}
		if arg == "--pretty" || arg == "--pretty=true" {
			return true
		}
	}
	return false
}
