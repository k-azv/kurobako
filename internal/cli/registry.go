package cli

import (
	"context"
	"fmt"
	"io"
	"reflect"
	"runtime"
	"sort"
	"strconv"
	"strings"

	"github.com/k-azv/kurobako/internal/controlwire"
)

type FlagKind int

const (
	FlagBool FlagKind = iota
	FlagString
	FlagInt
	FlagFloat
	FlagStringSlice
)

type ArgSpec struct {
	Name        string
	Description string
	Required    bool
	Variadic    bool
}

type FlagSpec struct {
	Name        string
	Short       string
	ValueName   string
	Kind        FlagKind
	Description string
	Required    bool
	Default     string
	Enum        []string
	Path        bool
}

type ResponseVariant struct {
	When string
	Type reflect.Type
}

type CommandSpec struct {
	Path             []string
	Summary          string
	Description      string
	Args             []ArgSpec
	Flags            []FlagSpec
	Offline          bool
	RawOutput        bool
	ResponseType     reflect.Type
	ResponseVariants []ResponseVariant
	Run              func(ctx context.Context, inv *Invocation) (any, []string, error)
}

type Invocation struct {
	Command *CommandSpec
	Args    []string
	Flags   map[string][]string
	DataDir string
	Pretty  bool
	Debug   bool
	Cwd     string
	Client  *Client
	Stdout  io.Writer
	Stderr  io.Writer
	Version string
}

func (inv *Invocation) HasFlag(name string) bool {
	_, ok := inv.Flags[name]
	return ok
}

func (inv *Invocation) Bool(name string) bool {
	vals := inv.Flags[name]
	if len(vals) == 0 {
		return false
	}
	v, err := strconv.ParseBool(vals[len(vals)-1])
	return err == nil && v
}

func (inv *Invocation) String(name string) string {
	vals := inv.Flags[name]
	if len(vals) == 0 {
		return ""
	}
	return vals[len(vals)-1]
}

func (inv *Invocation) StringSlice(name string) []string {
	rawVals := inv.Flags[name]
	if len(rawVals) == 0 {
		return nil
	}
	out := make([]string, 0, len(rawVals))
	for _, raw := range rawVals {
		for part := range strings.SplitSeq(raw, ",") {
			if trimmed := strings.TrimSpace(part); trimmed != "" {
				out = append(out, trimmed)
			}
		}
	}
	return out
}

func GlobalFlags() []FlagSpec {
	return []FlagSpec{
		{Name: "data-dir", ValueName: "path", Kind: FlagString, Description: "Override Kurobako data directory", Path: true},
		{Name: "pretty", Kind: FlagBool, Description: "Format JSON output with indentation"},
		{Name: "debug", Kind: FlagBool, Description: "Write diagnostic logs to stderr"},
		{Name: "verbose", Kind: FlagBool, Description: "Alias for --debug"},
		{Name: "help", Short: "h", Kind: FlagBool, Description: "Show help"},
		{Name: "version", Kind: FlagBool, Description: "Print version (root only)"},
	}
}

type parsedCommand struct {
	cmd      *CommandSpec
	args     []string
	flags    map[string][]string
	dataDir  string
	pretty   bool
	debug    bool
	showHelp bool
	showVer  bool
	helpPath []string
}

type parseError struct {
	code string
	msg  string
	hint string
}

// ShouldRunCLI 判断当前进程参数是否应跳过桌面 GUI 初始化直接走 CLI 分流
func ShouldRunCLI(argv []string) bool {
	return ShouldRunCLIForOS(argv, runtime.GOOS)
}

func ShouldRunCLIForOS(argv []string, goos string) bool {
	filtered := stripLaunchArgs(argv, goos)
	if len(filtered) == 0 {
		return false
	}
	if len(filtered) == 2 && filtered[0] == "--data-dir" && filtered[1] != "" && !strings.HasPrefix(filtered[1], "-") {
		return false
	}
	if len(filtered) == 1 && strings.HasPrefix(filtered[0], "--data-dir=") {
		return strings.TrimPrefix(filtered[0], "--data-dir=") == ""
	}
	return true
}

// ExtractDesktopDataDir 在桌面启动分流下提取可选的 --data-dir 参数值
func ExtractDesktopDataDir(argv []string) string {
	return ExtractDesktopDataDirForOS(argv, runtime.GOOS)
}

func ExtractDesktopDataDirForOS(argv []string, goos string) string {
	filtered := stripLaunchArgs(argv, goos)
	if len(filtered) == 2 && filtered[0] == "--data-dir" {
		return filtered[1]
	}
	if len(filtered) == 1 && strings.HasPrefix(filtered[0], "--data-dir=") {
		return strings.TrimPrefix(filtered[0], "--data-dir=")
	}
	return ""
}

// stripLaunchArgs strips macOS LaunchServices -psn_0_xxxxx arguments injected when a .app bundle
// is opened via Finder, Dock, or Spotlight. Without this filter, ShouldRunCLI treats -psn_* as a
// CLI subcommand, prints unknown_command (exit 2), and blocks GUI launch.
// Guarded by TestShouldRunCLIRouting.
func stripLaunchArgs(argv []string, goos string) []string {
	if goos != "darwin" {
		return argv
	}
	out := make([]string, 0, len(argv))
	for _, arg := range argv {
		if strings.HasPrefix(arg, "-psn_") {
			continue
		}
		out = append(out, arg)
	}
	return out
}

func paginationFlags() []FlagSpec {
	return []FlagSpec{
		{Name: "limit", ValueName: "n", Kind: FlagInt, Description: "Maximum items to return (1-100)", Default: strconv.Itoa(controlwire.DefaultPageLimit)},
		{Name: "offset", ValueName: "n", Kind: FlagInt, Description: "Number of items to skip (>= 0)", Default: "0"},
	}
}

func parsePaginationFlags(inv *Invocation) (int, int, error) {
	limit := controlwire.DefaultPageLimit
	if inv.HasFlag("limit") {
		v, err := strconv.Atoi(inv.String("limit"))
		if err != nil || v < 1 || v > controlwire.MaxPageLimit {
			return 0, 0, invalidArgsError(fmt.Sprintf("Flag --limit must be an integer between 1 and %d.", controlwire.MaxPageLimit), "")
		}
		limit = v
	}
	offset := 0
	if inv.HasFlag("offset") {
		v, err := strconv.Atoi(inv.String("offset"))
		if err != nil || v < 0 {
			return 0, 0, invalidArgsError("Flag --offset must be an integer >= 0.", "")
		}
		offset = v
	}
	return limit, offset, nil
}

func invalidArgsError(message, hint string) *APIError {
	apiErr, _ := controlwire.ResolveError(controlwire.CodeInvalidArgs, nil, nil, message, hint)
	return &APIError{Payload: apiErr}
}

func dedupeStrings(raw []string) []string {
	if len(raw) == 0 {
		return nil
	}
	seen := make(map[string]struct{}, len(raw))
	out := make([]string, 0, len(raw))
	for _, s := range raw {
		s = strings.TrimSpace(s)
		if s == "" {
			continue
		}
		if _, ok := seen[s]; ok {
			continue
		}
		seen[s] = struct{}{}
		out = append(out, s)
	}
	return out
}

func hasDebugFlag(argv []string) bool {
	for _, arg := range argv {
		if arg == "--" {
			break
		}
		if arg == "--debug" || arg == "--verbose" || arg == "--debug=true" || arg == "--verbose=true" {
			return true
		}
	}
	return false
}

func parseCommand(specs []*CommandSpec, argv []string, cwd string) (parsedCommand, *parseError) {
	globalByName := map[string]FlagSpec{}
	globalByShort := map[string]FlagSpec{}
	for _, f := range GlobalFlags() {
		globalByName[f.Name] = f
		if f.Short != "" {
			globalByShort[f.Short] = f
		}
	}

	// Pass 1: separate command/positional tokens from flag tokens so global flags work before or after commands.
	var positionals []string
	var posIndices []int
	var rawFlags []rawFlagToken
	endOfFlags := false
	for i := 0; i < len(argv); i++ {
		tok := argv[i]
		if endOfFlags || tok == "-" || !strings.HasPrefix(tok, "-") {
			positionals = append(positionals, tok)
			posIndices = append(posIndices, i)
			continue
		}
		if tok == "--" {
			endOfFlags = true
			continue
		}
		if len(rawFlags) > 0 && !rawFlags[len(rawFlags)-1].hasValue && rawFlags[len(rawFlags)-1].nextIndex == i && isNegativeNumberToken(tok) {
			rawFlags[len(rawFlags)-1].candidateVal = tok
			positionals = append(positionals, tok)
			posIndices = append(posIndices, i)
			continue
		}
		name, val, hasEq, isShort, ok := splitFlagToken(tok)
		if !ok {
			return parsedCommand{}, &parseError{code: controlwire.CodeInvalidArgs, msg: fmt.Sprintf("Invalid flag %q.", tok)}
		}
		if hasEq {
			rawFlags = append(rawFlags, rawFlagToken{name: name, value: val, hasValue: true, isShort: isShort, raw: tok})
			continue
		}
		spec, known := lookupFlagSpec(name, isShort, globalByName, globalByShort)
		if known && spec.Name == "version" && len(positionals) > 0 {
			// Subcommands such as `node version select|delete` declare a string --version flag; defer to Pass 2.
			known = false
		}
		if known && spec.Kind == FlagBool {
			rawFlags = append(rawFlags, rawFlagToken{name: spec.Name, value: "true", hasValue: true, raw: tok})
			continue
		}
		if known && spec.Kind != FlagBool {
			if i+1 >= len(argv) {
				return parsedCommand{}, &parseError{code: controlwire.CodeInvalidArgs, msg: fmt.Sprintf("Flag --%s requires a value.", spec.Name)}
			}
			i++
			rawFlags = append(rawFlags, rawFlagToken{name: spec.Name, value: argv[i], hasValue: true, raw: tok})
			continue
		}
		// Command-specific flags are validated in Pass 2 after matching the command path.
		rawFlags = append(rawFlags, rawFlagToken{name: name, hasValue: false, isShort: isShort, raw: tok, nextIndex: i + 1})
		if i+1 < len(argv) && !strings.HasPrefix(argv[i+1], "-") {
			rawFlags[len(rawFlags)-1].candidateVal = argv[i+1]
		}
	}

	flags := map[string][]string{}
	cmd, consumed, isGroupPrefix := matchCommand(specs, positionals)
	if len(rawFlags) > 0 {
		cmdByName := map[string]FlagSpec{}
		cmdByShort := map[string]FlagSpec{}
		if cmd != nil {
			for _, f := range cmd.Flags {
				cmdByName[f.Name] = f
				if f.Short != "" {
					cmdByShort[f.Short] = f
				}
			}
		}
		skipConsumed := map[int]bool{}
		for _, rf := range rawFlags {
			spec, known := lookupFlagSpec(rf.name, rf.isShort, cmdByName, cmdByShort)
			if !known {
				spec, known = lookupFlagSpec(rf.name, rf.isShort, globalByName, globalByShort)
			}
			if !known {
				// Defer unknown-flag reporting if --help is requested at this level.
				if containsHelpFlag(rawFlags) {
					continue
				}
				return parsedCommand{}, &parseError{
					code: controlwire.CodeInvalidArgs,
					msg:  fmt.Sprintf("Unknown flag %q.", rf.raw),
					hint: usageHint(cmd),
				}
			}
			val := rf.value
			if !rf.hasValue {
				if spec.Kind == FlagBool {
					val = "true"
				} else {
					if rf.candidateVal == "" {
						return parsedCommand{}, &parseError{
							code: controlwire.CodeInvalidArgs,
							msg:  fmt.Sprintf("Flag --%s requires a value.", spec.Name),
							hint: usageHint(cmd),
						}
					}
					val = rf.candidateVal
					skipConsumed[rf.nextIndex] = true
				}
			}
			if err := validateFlagValue(spec, val); err != nil {
				return parsedCommand{}, &parseError{code: controlwire.CodeInvalidArgs, msg: err.Error(), hint: usageHint(cmd)}
			}
			if spec.Path {
				abs, err := controlwire.ResolvePathFrom(val, cwd)
				if err != nil {
					return parsedCommand{}, &parseError{code: controlwire.CodeInvalidArgs, msg: err.Error()}
				}
				val = abs
			}
			flags[spec.Name] = append(flags[spec.Name], val)
		}
		if len(skipConsumed) > 0 {
			filtered := make([]string, 0, len(positionals))
			for idx, pos := range positionals {
				if !skipConsumed[posIndices[idx]] {
					filtered = append(filtered, pos)
				}
			}
			positionals = filtered
			cmd, consumed, isGroupPrefix = matchCommand(specs, positionals)
		}
	}

	showVer := lastBool(flags["version"])
	if cmd != nil {
		for _, f := range cmd.Flags {
			if f.Name == "version" {
				showVer = false
				break
			}
		}
	}
	parsed := parsedCommand{
		cmd:      cmd,
		flags:    flags,
		pretty:   lastBool(flags["pretty"]),
		debug:    lastBool(flags["debug"]) || lastBool(flags["verbose"]),
		showHelp: lastBool(flags["help"]),
		showVer:  showVer,
	}
	if vals := flags["data-dir"]; len(vals) > 0 {
		parsed.dataDir = vals[len(vals)-1]
	}

	if parsed.showVer && cmd == nil && len(positionals) == 0 {
		return parsed, nil
	}
	if parsed.showHelp {
		if cmd != nil {
			parsed.helpPath = cmd.Path
		} else if isGroupPrefix {
			parsed.helpPath = positionals
		}
		return parsed, nil
	}
	if parsed.showVer && cmd != nil {
		return parsedCommand{}, &parseError{
			code: controlwire.CodeInvalidArgs,
			msg:  "Flag --version is only valid at the root command.",
			hint: "Usage: kurobako --version",
		}
	}
	if cmd == nil {
		if len(positionals) == 0 {
			parsed.showHelp = true
			return parsed, nil
		}
		if isGroupPrefix {
			return parsedCommand{}, &parseError{
				code: controlwire.CodeInvalidArgs,
				msg:  fmt.Sprintf("Command group %q requires a subcommand.", strings.Join(positionals, " ")),
				hint: fmt.Sprintf("Usage: kurobako %s --help", strings.Join(positionals, " ")),
			}
		}
		return parsedCommand{}, &parseError{
			code: controlwire.CodeUnknownCommand,
			msg:  fmt.Sprintf("Unknown command %q.", strings.Join(positionals, " ")),
			hint: "Run 'kurobako --help' to list available commands.",
		}
	}
	parsed.args = positionals[consumed:]
	if err := validateArgsAndRequiredFlags(cmd, parsed.args, parsed.flags); err != nil {
		return parsedCommand{}, err
	}
	return parsed, nil
}

type rawFlagToken struct {
	name         string
	value        string
	hasValue     bool
	isShort      bool
	raw          string
	nextIndex    int
	candidateVal string
}

func isNegativeNumberToken(tok string) bool {
	if len(tok) < 2 || tok[0] != '-' {
		return false
	}
	if (tok[1] < '0' || tok[1] > '9') && tok[1] != '.' {
		return false
	}
	_, err := strconv.ParseFloat(tok, 64)
	return err == nil
}

func splitFlagToken(tok string) (name, value string, hasEq, isShort, ok bool) {
	if strings.HasPrefix(tok, "--") {
		rest := tok[2:]
		if rest == "" {
			return "", "", false, false, false
		}
		name, value, hasEq = strings.Cut(rest, "=")
		return name, value, hasEq, false, name != ""
	}
	if strings.HasPrefix(tok, "-") && len(tok) > 1 {
		rest := tok[1:]
		name, value, hasEq = strings.Cut(rest, "=")
		return name, value, hasEq, true, name != ""
	}
	return "", "", false, false, false
}

func lookupFlagSpec(name string, isShort bool, byName, byShort map[string]FlagSpec) (FlagSpec, bool) {
	if isShort {
		spec, ok := byShort[name]
		return spec, ok
	}
	spec, ok := byName[name]
	return spec, ok
}

func containsHelpFlag(rawFlags []rawFlagToken) bool {
	for _, rf := range rawFlags {
		if (!rf.isShort && rf.name == "help") || (rf.isShort && rf.name == "h") {
			return true
		}
	}
	return false
}

func matchCommand(specs []*CommandSpec, positionals []string) (best *CommandSpec, consumed int, isGroupPrefix bool) {
	for _, spec := range specs {
		if len(spec.Path) == 0 || len(spec.Path) > len(positionals) {
			if len(positionals) > 0 && hasPathPrefix(spec.Path, positionals) {
				isGroupPrefix = true
			}
			continue
		}
		if hasPathPrefix(spec.Path, positionals[:len(spec.Path)]) && len(spec.Path) > consumed {
			best = spec
			consumed = len(spec.Path)
		}
	}
	if best != nil {
		return best, consumed, false
	}
	return nil, 0, isGroupPrefix
}

func hasPathPrefix(path, prefix []string) bool {
	if len(prefix) > len(path) {
		return false
	}
	for i := range prefix {
		if path[i] != prefix[i] {
			return false
		}
	}
	return true
}

func validateFlagValue(spec FlagSpec, val string) error {
	switch spec.Kind {
	case FlagBool:
		if _, err := strconv.ParseBool(val); err != nil {
			return fmt.Errorf("Flag --%s expects a boolean value.", spec.Name)
		}
	case FlagInt:
		if _, err := strconv.ParseInt(val, 10, 64); err != nil {
			return fmt.Errorf("Flag --%s expects an integer value.", spec.Name)
		}
	case FlagFloat:
		if _, err := strconv.ParseFloat(val, 64); err != nil {
			return fmt.Errorf("Flag --%s expects a numeric value.", spec.Name)
		}
	}
	if len(spec.Enum) > 0 {
		matched := false
		for _, allowed := range spec.Enum {
			if val == allowed {
				matched = true
				break
			}
		}
		if !matched {
			return fmt.Errorf("Flag --%s must be one of: %s.", spec.Name, strings.Join(spec.Enum, ", "))
		}
	}
	return nil
}

func validateArgsAndRequiredFlags(cmd *CommandSpec, args []string, flags map[string][]string) *parseError {
	requiredArgs := 0
	hasVariadic := false
	for _, a := range cmd.Args {
		if a.Required {
			requiredArgs++
		}
		if a.Variadic {
			hasVariadic = true
		}
	}
	if len(args) < requiredArgs {
		return &parseError{
			code: controlwire.CodeInvalidArgs,
			msg:  fmt.Sprintf("Command %q requires at least %d argument(s).", strings.Join(cmd.Path, " "), requiredArgs),
			hint: usageHint(cmd),
		}
	}
	if !hasVariadic && len(args) > len(cmd.Args) {
		return &parseError{
			code: controlwire.CodeInvalidArgs,
			msg:  fmt.Sprintf("Unexpected argument %q.", args[len(cmd.Args)]),
			hint: usageHint(cmd),
		}
	}
	for _, f := range cmd.Flags {
		if f.Required && len(flags[f.Name]) == 0 {
			return &parseError{
				code: controlwire.CodeInvalidArgs,
				msg:  fmt.Sprintf("Missing required flag --%s.", f.Name),
				hint: usageHint(cmd),
			}
		}
	}
	return nil
}

func lastBool(vals []string) bool {
	if len(vals) == 0 {
		return false
	}
	v, err := strconv.ParseBool(vals[len(vals)-1])
	return err == nil && v
}

func usageHint(cmd *CommandSpec) string {
	if cmd == nil {
		return "Run 'kurobako --help' for usage."
	}
	var b strings.Builder
	b.WriteString("Usage: kurobako ")
	b.WriteString(strings.Join(cmd.Path, " "))
	for _, a := range cmd.Args {
		b.WriteByte(' ')
		if a.Required {
			b.WriteByte('<')
			b.WriteString(a.Name)
			if a.Variadic {
				b.WriteString("...")
			}
			b.WriteByte('>')
		} else {
			b.WriteByte('[')
			b.WriteString(a.Name)
			if a.Variadic {
				b.WriteString("...")
			}
			b.WriteByte(']')
		}
	}
	return b.String()
}

func domainSummary(top, fallback string) string {
	switch top {
	case "project":
		return "Manage projects (list, get, create, update, duplicate, export, delete)"
	case "canvas":
		return "Read compact canvas topology and manage canvas groups"
	case "node":
		return "Inspect, create, update, wire refs, manage versions, submit, extract frames, delete"
	case "task":
		return "List, inspect, wait for, cancel, and abandon background tasks"
	case "asset":
		return "List, inspect, import, export, and delete project assets"
	case "library":
		return "List library items, save assets, and manage design sheets"
	case "model":
		return "List enabled models and inspect parameter schemas or dynamic options"
	default:
		return fallback
	}
}

func RenderHelp(specs []*CommandSpec, path []string, version string) string {
	var b strings.Builder
	if len(path) == 0 {
		fmt.Fprintf(&b, "Kurobako CLI (%s)\n", version)
		b.WriteString("Local control CLI for the running Kurobako desktop application.\n\n")
		b.WriteString("Usage:\n  kurobako <command> [flags]\n\nCommands:\n")
		seenTop := map[string]string{}
		seenMeta := map[string]string{}
		for _, spec := range specs {
			if len(spec.Path) == 0 {
				continue
			}
			top := spec.Path[0]
			if spec.Offline {
				if _, ok := seenMeta[top]; !ok {
					seenMeta[top] = spec.Summary
				}
				continue
			}
			if _, ok := seenTop[top]; !ok {
				summary := spec.Summary
				if len(spec.Path) > 1 {
					summary = domainSummary(top, top+" commands")
				}
				seenTop[top] = summary
			}
		}
		for _, k := range []string{"status", "project", "canvas", "node", "task", "asset", "library", "model"} {
			if summary, ok := seenTop[k]; ok {
				fmt.Fprintf(&b, "  %-12s %s\n", k, summary)
				delete(seenTop, k)
			}
		}
		extra := make([]string, 0, len(seenTop))
		for k := range seenTop {
			extra = append(extra, k)
		}
		sort.Strings(extra)
		for _, k := range extra {
			fmt.Fprintf(&b, "  %-12s %s\n", k, seenTop[k])
		}
		if len(seenMeta) > 0 {
			b.WriteString("\nOffline Meta Commands:\n")
			metaKeys := make([]string, 0, len(seenMeta))
			for k := range seenMeta {
				metaKeys = append(metaKeys, k)
			}
			sort.Strings(metaKeys)
			for _, k := range metaKeys {
				fmt.Fprintf(&b, "  %-12s %s\n", k, seenMeta[k])
			}
		}
		writeFlagsHelp(&b, "Global Flags", GlobalFlags())
		b.WriteString("\nLearn more:\n")
		b.WriteString("  kurobako skill                 Print compact agent usage guide (Markdown, offline)\n")
		b.WriteString("  kurobako discover [path...]    Inspect command args, flags, and output JSON Schema (offline)\n")
		b.WriteString("  kurobako <command> --help      Show exact flags and usage for a command\n")
		return b.String()
	}

	var exact *CommandSpec
	var children []*CommandSpec
	for _, spec := range specs {
		if len(spec.Path) == len(path) && hasPathPrefix(spec.Path, path) {
			exact = spec
		} else if len(spec.Path) > len(path) && hasPathPrefix(spec.Path, path) {
			children = append(children, spec)
		}
	}
	if exact != nil {
		b.WriteString(usageHint(exact))
		b.WriteString("\n\n")
		b.WriteString(exact.Summary)
		b.WriteString("\n")
		if exact.Description != "" {
			b.WriteString("\n")
			b.WriteString(exact.Description)
			b.WriteString("\n")
		}
		if len(exact.Args) > 0 {
			b.WriteString("\nArguments:\n")
			for _, a := range exact.Args {
				fmt.Fprintf(&b, "  %-16s %s\n", a.Name, a.Description)
			}
		}
		if len(exact.Flags) > 0 {
			writeFlagsHelp(&b, "Flags", exact.Flags)
		}
		writeFlagsHelp(&b, "Global Flags", GlobalFlags())
		return b.String()
	}
	fmt.Fprintf(&b, "Usage: kurobako %s <subcommand> [flags]\n\nSubcommands:\n", strings.Join(path, " "))
	sort.Slice(children, func(i, j int) bool {
		return strings.Join(children[i].Path, " ") < strings.Join(children[j].Path, " ")
	})
	for _, c := range children {
		fmt.Fprintf(&b, "  %-24s %s\n", strings.Join(c.Path[len(path):], " "), c.Summary)
	}
	writeFlagsHelp(&b, "Global Flags", GlobalFlags())
	return b.String()
}

func writeFlagsHelp(b *strings.Builder, title string, flags []FlagSpec) {
	fmt.Fprintf(b, "\n%s:\n", title)
	for _, f := range flags {
		label := "--" + f.Name
		if f.Short != "" {
			label = "-" + f.Short + ", " + label
		}
		if f.Kind != FlagBool {
			name := f.ValueName
			if name == "" {
				name = "value"
			}
			label += " <" + name + ">"
		}
		fmt.Fprintf(b, "  %-24s %s\n", label, f.Description)
	}
}
