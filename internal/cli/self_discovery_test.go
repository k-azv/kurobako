package cli_test

import (
	"bytes"
	"context"
	"encoding/json"
	"os"
	"reflect"
	"regexp"
	"strconv"
	"strings"
	"testing"

	"github.com/k-azv/kurobako/internal/cli"
	"github.com/k-azv/kurobako/internal/controlwire"
)

func runOfflineCLI(t *testing.T, args ...string) (int, string, string) {
	t.Helper()
	var stdout, stderr bytes.Buffer
	code := cli.Run(context.Background(), args, cli.Options{
		Version: "0.1.0-test",
		Stdout:  &stdout,
		Stderr:  &stderr,
	})
	return code, stdout.String(), stderr.String()
}

func TestDiscoverIndexDrillDownAllAndErrors(t *testing.T) {
	t.Parallel()

	t.Run("index_is_compact_and_matches_controlwire_constants", func(t *testing.T) {
		t.Parallel()
		code, out, errOut := runOfflineCLI(t, "discover")
		if code != controlwire.ExitOK || errOut != "" {
			t.Fatalf("discover = (%d, err=%q, out=%q)", code, errOut, out)
		}
		if strings.Count(strings.TrimSuffix(out, "\n"), "\n") != 0 {
			t.Fatalf("default discover output must be single-line JSON: %q", out)
		}
		var env controlwire.Envelope[cli.DiscoverResult]
		if err := json.Unmarshal([]byte(out), &env); err != nil || !env.OK || env.Schema != controlwire.EnvelopeSchema || env.Data == nil {
			t.Fatalf("invalid discover envelope: err=%v out=%q", err, out)
		}
		data := env.Data
		if data.CLIVersion != "0.1.0-test" || data.EnvelopeSchema != controlwire.EnvelopeSchema {
			t.Fatalf("unexpected metadata: version=%q schema=%q", data.CLIVersion, data.EnvelopeSchema)
		}
		if len(data.Details) != 0 {
			t.Fatalf("compact discover index must not inline command details, got %d", len(data.Details))
		}
		wantExits := controlwire.ExitCodeSpecs()
		if len(data.ExitCodes) != 7 || len(data.ExitCodes) != len(wantExits) {
			t.Fatalf("exit_codes len = %d, want 7 (%d)", len(data.ExitCodes), len(wantExits))
		}
		for i, want := range wantExits {
			if data.ExitCodes[i] != want {
				t.Fatalf("exit_codes[%d] = %+v, want %+v", i, data.ExitCodes[i], want)
			}
		}
		wantErrors := controlwire.ErrorSpecs()
		if len(data.ErrorCodes) != len(wantErrors) {
			t.Fatalf("error_codes len = %d, want %d", len(data.ErrorCodes), len(wantErrors))
		}
		for i, want := range wantErrors {
			if data.ErrorCodes[i] != want {
				t.Fatalf("error_codes[%d] = %+v, want %+v", i, data.ErrorCodes[i], want)
			}
		}
		foundConnBroken := false
		for _, spec := range data.ErrorCodes {
			if spec.Code == controlwire.CodeControlConnectionBroken {
				foundConnBroken = true
				if spec.ExitCode != controlwire.ExitHostUnavailable || !spec.Retryable {
					t.Fatalf("unexpected control_connection_broken spec: %+v", spec)
				}
			}
		}
		if !foundConnBroken {
			t.Fatalf("discover error_codes missing %q", controlwire.CodeControlConnectionBroken)
		}
		if len(data.Commands) != 45 {
			t.Fatalf("commands index len = %d, want 45 (43 business + 2 meta)", len(data.Commands))
		}
		offlineCount := 0
		for _, item := range data.Commands {
			if item.Path == "" || item.Summary == "" {
				t.Fatalf("empty command index entry: %+v", item)
			}
			if item.Offline {
				offlineCount++
			}
		}
		if offlineCount != 2 {
			t.Fatalf("offline command count = %d, want 2 (skill, discover)", offlineCount)
		}
	})

	t.Run("three_level_drill_down_and_pretty", func(t *testing.T) {
		t.Parallel()
		for _, tc := range []struct {
			path     []string
			wantPath string
			wantFlag string
			wantArg  string
			wantProp string
		}{
			{[]string{"node", "ref", "add"}, "node ref add", "design-sheet", "", "slot_id"},
			{[]string{"library", "design-sheet", "get"}, "library design-sheet get", "", "design_sheet_id", "items"},
		} {
			args := append([]string{"discover"}, tc.path...)
			args = append(args, "--pretty")
			code, out, errOut := runOfflineCLI(t, args...)
			if code != controlwire.ExitOK || errOut != "" {
				t.Fatalf("discover %v = (%d, err=%q, out=%q)", tc.path, code, errOut, out)
			}
			if !strings.Contains(out, "\n  \"ok\": true") {
				t.Fatalf("expected pretty-printed JSON for discover %v: %q", tc.path, out)
			}
			var raw struct {
				Schema string `json:"schema"`
				OK     bool   `json:"ok"`
				Data   struct {
					Details []struct {
						Path         string             `json:"path"`
						Args         []cli.DiscoverArg  `json:"args"`
						Flags        []cli.DiscoverFlag `json:"flags"`
						OutputFormat string             `json:"output_format"`
						OutputSchema map[string]any     `json:"output_schema"`
					} `json:"details"`
				} `json:"data"`
			}
			if err := json.Unmarshal([]byte(out), &raw); err != nil || !raw.OK || len(raw.Data.Details) != 1 {
				t.Fatalf("unexpected discover %v output: err=%v out=%q", tc.path, err, out)
			}
			detail := raw.Data.Details[0]
			if detail.Path != tc.wantPath || detail.OutputFormat != "json" {
				t.Fatalf("unexpected detail header: %+v", detail)
			}
			if detail.OutputSchema["$schema"] == "" || detail.OutputSchema["type"] != "object" {
				t.Fatalf("invalid output_schema for %s: %+v", tc.wantPath, detail.OutputSchema)
			}
			props, _ := detail.OutputSchema["properties"].(map[string]any)
			if _, ok := props[tc.wantProp]; !ok {
				t.Fatalf("output_schema for %s missing property %q: %+v", tc.wantPath, tc.wantProp, props)
			}
			if tc.wantFlag != "" {
				found := false
				for _, f := range detail.Flags {
					if f.Name == tc.wantFlag {
						found = true
						break
					}
				}
				if !found {
					t.Fatalf("discover %s missing flag --%s", tc.wantPath, tc.wantFlag)
				}
			}
			if tc.wantArg != "" {
				found := false
				for _, a := range detail.Args {
					if a.Name == tc.wantArg && a.Required {
						found = true
						break
					}
				}
				if !found {
					t.Fatalf("discover %s missing required arg %q", tc.wantPath, tc.wantArg)
				}
			}
		}
	})

	t.Run("all_exports_full_schemas_for_all_43_business_commands", func(t *testing.T) {
		t.Parallel()
		code, out, errOut := runOfflineCLI(t, "discover", "--all")
		if code != controlwire.ExitOK || errOut != "" {
			t.Fatalf("discover --all = (%d, err=%q)", code, errOut)
		}
		var env controlwire.Envelope[cli.DiscoverResult]
		if err := json.Unmarshal([]byte(out), &env); err != nil || !env.OK || env.Data == nil {
			t.Fatalf("decode discover --all: %v", err)
		}
		if len(env.Data.Details) != 45 || len(env.Data.ErrorCodes) == 0 || len(env.Data.ExitCodes) != 7 {
			t.Fatalf("unexpected --all counts: details=%d errors=%d exits=%d", len(env.Data.Details), len(env.Data.ErrorCodes), len(env.Data.ExitCodes))
		}
		businessCount := 0
		foundSubmitWaitVariant := false
		for _, d := range env.Data.Details {
			if d.Path == "skill" {
				if d.OutputFormat != "markdown" || d.OutputSchema != nil {
					t.Fatalf("skill discover detail must be markdown with nil output_schema: %+v", d)
				}
				continue
			}
			if d.Path == "discover" {
				if d.OutputSchema == nil {
					t.Fatalf("discover must expose its own output_schema")
				}
				continue
			}
			businessCount++
			if d.OutputSchema == nil {
				t.Fatalf("business command %q missing output_schema", d.Path)
			}
			rawSchema, err := json.Marshal(d.OutputSchema)
			if err != nil {
				t.Fatalf("marshal output_schema for %q: %v", d.Path, err)
			}
			if !json.Valid(rawSchema) || d.OutputSchema.Type != "object" {
				t.Fatalf("business command %q has invalid output_schema: %s", d.Path, rawSchema)
			}
			if d.Path == "node submit" {
				for _, v := range d.OutputVariants {
					if v.When == "--wait" && v.OutputSchema != nil && v.OutputSchema.Type == "object" {
						foundSubmitWaitVariant = true
					}
				}
			}
		}
		if businessCount != 43 {
			t.Fatalf("business command count = %d, want 43", businessCount)
		}
		if !foundSubmitWaitVariant {
			t.Fatalf("expected node submit --wait output variant in discover --all")
		}
	})

	t.Run("domain_drill_down", func(t *testing.T) {
		t.Parallel()
		code, out, errOut := runOfflineCLI(t, "discover", "node", "version")
		if code != controlwire.ExitOK || errOut != "" {
			t.Fatalf("discover node version = (%d, err=%q, out=%q)", code, errOut, out)
		}
		var env controlwire.Envelope[cli.DiscoverResult]
		if err := json.Unmarshal([]byte(out), &env); err != nil || !env.OK || env.Data == nil {
			t.Fatalf("decode discover node version: %v", err)
		}
		if len(env.Data.Details) != 3 {
			t.Fatalf("discover node version details len = %d, want 3", len(env.Data.Details))
		}
	})

	t.Run("unknown_path_and_conflicting_all_return_exit_2", func(t *testing.T) {
		t.Parallel()
		for _, tc := range []struct {
			name     string
			args     []string
			wantCode string
		}{
			{"unknown top path", []string{"discover", "bogus"}, controlwire.CodeUnknownCommand},
			{"unknown nested path", []string{"discover", "node", "ref", "bogus"}, controlwire.CodeUnknownCommand},
			{"all combined with path", []string{"discover", "--all", "node"}, controlwire.CodeInvalidArgs},
		} {
			t.Run(tc.name, func(t *testing.T) {
				t.Parallel()
				code, out, errOut := runOfflineCLI(t, tc.args...)
				if code != controlwire.ExitInvalidArgs || errOut != "" {
					t.Fatalf("args %v = (%d, err=%q, out=%q)", tc.args, code, errOut, out)
				}
				var env controlwire.ErrorEnvelope
				if err := json.Unmarshal([]byte(out), &env); err != nil || env.OK || env.Error == nil || env.Error.Code != tc.wantCode {
					t.Fatalf("args %v unexpected envelope: %q (err=%v)", tc.args, out, err)
				}
			})
		}
	})
}

func TestSkillOutputAndRootHelp(t *testing.T) {
	t.Parallel()

	t.Run("skill_raw_markdown_offline_budget_and_neutrality", func(t *testing.T) {
		t.Parallel()
		code, out, errOut := runOfflineCLI(t, "skill")
		if code != controlwire.ExitOK || errOut != "" {
			t.Fatalf("skill = (%d, err=%q, len=%d)", code, errOut, len(out))
		}
		if len(out) == 0 || len(out) > 6000 {
			t.Fatalf("skill byte length = %d, want in (0, 6000]", len(out))
		}
		t.Logf("rendered kurobako skill byte count = %d / 6000", len(out))
		if strings.HasPrefix(strings.TrimLeft(out, "\ufeff"), "---") {
			t.Fatalf("skill output must not include YAML frontmatter: %q", out[:min(len(out), 80)])
		}
		if json.Valid([]byte(out)) {
			t.Fatalf("skill output must be raw Markdown, not a JSON envelope")
		}
		lower := strings.ToLower(out)
		for _, forbidden := range []string{"claude", "codex", "cursor", "opencode", "windsurf", "copilot", "you must ask the user", "act as a"} {
			if strings.Contains(lower, forbidden) {
				t.Fatalf("skill output violated neutrality/prompt-injection guard with %q", forbidden)
			}
		}
		for _, spec := range cli.DefaultCommands() {
			path := strings.Join(spec.Path, " ")
			if !strings.Contains(out, path) {
				t.Fatalf("rendered skill missing command %q", path)
			}
		}
	})

	t.Run("skill_rejects_extra_args_and_unknown_flags", func(t *testing.T) {
		t.Parallel()
		for _, args := range [][]string{{"skill", "extra"}, {"skill", "--bogus"}} {
			code, out, errOut := runOfflineCLI(t, args...)
			if code != controlwire.ExitInvalidArgs || errOut != "" {
				t.Fatalf("args %v = (%d, err=%q, out=%q)", args, code, errOut, out)
			}
			var env controlwire.ErrorEnvelope
			if err := json.Unmarshal([]byte(out), &env); err != nil || env.OK || env.Error == nil {
				t.Fatalf("args %v expected JSON error envelope, got %q (err=%v)", args, out, err)
			}
		}
	})

	t.Run("root_help_points_to_skill_and_discover", func(t *testing.T) {
		t.Parallel()
		code, out, errOut := runOfflineCLI(t, "--help")
		if code != controlwire.ExitOK || errOut != "" {
			t.Fatalf("--help = (%d, err=%q, out=%q)", code, errOut, out)
		}
		if !strings.Contains(out, "kurobako skill") || !strings.Contains(out, "kurobako discover") {
			t.Fatalf("root --help must point to kurobako skill and kurobako discover:\n%s", out)
		}
		for _, domain := range []string{"status", "project", "canvas", "node", "task", "asset", "library", "model", "skill", "discover"} {
			if !strings.Contains(out, domain) {
				t.Fatalf("root --help missing command %q:\n%s", domain, out)
			}
		}
		if lines := strings.Count(strings.TrimSuffix(out, "\n"), "\n") + 1; lines > 45 {
			t.Fatalf("root --help should stay compact (<= 45 lines), got %d:\n%s", lines, out)
		}
	})
}

func TestSelfDiscoveryDriftGuards(t *testing.T) {
	t.Parallel()

	rawSkill, err := os.ReadFile("SKILL.md")
	if err != nil {
		t.Fatalf("read SKILL.md: %v", err)
	}
	prose := string(rawSkill)
	specs := cli.DefaultCommands()
	globalFlags := map[string]bool{}
	for _, f := range cli.GlobalFlags() {
		globalFlags[f.Name] = true
	}

	// 1. Static SKILL.md command and flag examples must match the real command tree.
	inlineSpanRe := regexp.MustCompile("`([^`\n]+)`")
	examplesChecked := 0
	for _, match := range inlineSpanRe.FindAllStringSubmatch(prose, -1) {
		span := strings.TrimSpace(match[1])
		if !strings.HasPrefix(span, "kurobako ") {
			continue
		}
		examplesChecked++
		verifySkillCommandSpan(t, span, specs, globalFlags)
	}
	if examplesChecked < 8 {
		t.Fatalf("expected >= 8 kurobako command examples verified in SKILL.md, got %d", examplesChecked)
	}

	// 2. Envelope schema, all 7 exit codes, and core error codes must match controlwire constants.
	if !strings.Contains(prose, controlwire.EnvelopeSchema) {
		t.Fatalf("SKILL.md missing envelope schema constant %q", controlwire.EnvelopeSchema)
	}
	for _, exit := range controlwire.ExitCodeSpecs() {
		token := "`" + strconv.Itoa(exit.Code) + "`"
		if !strings.Contains(prose, token) {
			t.Fatalf("SKILL.md missing exit code %s (%s)", token, exit.Name)
		}
	}
	for _, code := range []string{
		controlwire.CodeDesktopNotRunning,
		controlwire.CodeDesktopShuttingDown,
		controlwire.CodeConfigRevisionConflict,
		controlwire.CodeControlAuthFailed,
		controlwire.CodeTaskEnginePaused,
	} {
		if !strings.Contains(prose, code) {
			t.Fatalf("SKILL.md missing core error code %q", code)
		}
	}
	// Any snake_case code-like token ending in known error suffixes must exist in controlwire.
	knownErrorCodes := make(map[string]bool)
	for _, spec := range controlwire.ErrorSpecs() {
		knownErrorCodes[spec.Code] = true
	}
	errTokenRe := regexp.MustCompile("`([a-z]+_[a-z_]+)`")
	for _, match := range errTokenRe.FindAllStringSubmatch(prose, -1) {
		tok := match[1]
		if strings.HasSuffix(tok, "_running") || strings.HasSuffix(tok, "_down") ||
			strings.HasSuffix(tok, "_conflict") || strings.HasSuffix(tok, "_failed") ||
			strings.HasSuffix(tok, "_paused") {
			if !knownErrorCodes[tok] {
				t.Fatalf("SKILL.md references unknown error code %q", tok)
			}
		}
	}

	// 3. Exact 8 business domains, 43 business leaf commands, and 2 offline meta commands.
	domains := map[string]bool{}
	businessCount := 0
	metaCount := 0
	for _, spec := range specs {
		path := strings.Join(spec.Path, " ")
		if spec.Offline {
			metaCount++
			continue
		}
		businessCount++
		domains[spec.Path[0]] = true
		if spec.ResponseType == nil {
			t.Fatalf("business command %q has nil ResponseType", path)
		}
		if _, err := cli.GenerateOutputSchema(spec.ResponseType); err != nil {
			t.Fatalf("business command %q failed schema reflection: %v", path, err)
		}
		for _, v := range spec.ResponseVariants {
			if _, err := cli.GenerateOutputSchema(v.Type); err != nil {
				t.Fatalf("business command %q variant %q failed schema reflection: %v", path, v.When, err)
			}
		}
	}
	if len(domains) != 8 || businessCount != 43 || metaCount != 2 {
		t.Fatalf("command tree drift: domains=%d business=%d meta=%d (want 8, 43, 2)", len(domains), businessCount, metaCount)
	}

	// 4. Schema generator must reject untyped any fields.
	type badDTO struct {
		Value any `json:"value"`
	}
	if _, err := cli.GenerateOutputSchema(reflect.TypeFor[badDTO]()); err == nil {
		t.Fatal("expected GenerateOutputSchema to reject untyped any field")
	}
}

func verifySkillCommandSpan(t *testing.T, span string, specs []*cli.CommandSpec, globalFlags map[string]bool) {
	t.Helper()
	tokens := strings.Fields(span)[1:] // drop leading "kurobako"
	var cmdPath []string
	var flags []string
	for _, tok := range tokens {
		if strings.HasPrefix(tok, "--") {
			name, _, _ := strings.Cut(strings.TrimPrefix(tok, "--"), "=")
			flags = append(flags, name)
			continue
		}
		if strings.HasPrefix(tok, "<") || strings.HasPrefix(tok, "[") || len(flags) > 0 {
			continue
		}
		cmdPath = append(cmdPath, tok)
	}
	var matched []*cli.CommandSpec
	for _, spec := range specs {
		if len(cmdPath) == 0 {
			matched = append(matched, spec)
			continue
		}
		if len(spec.Path) >= len(cmdPath) {
			ok := true
			for i := range cmdPath {
				if spec.Path[i] != cmdPath[i] {
					ok = false
					break
				}
			}
			if ok {
				matched = append(matched, spec)
			}
		}
	}
	if len(matched) == 0 {
		t.Fatalf("SKILL.md command example %q references unknown path %q", span, strings.Join(cmdPath, " "))
	}
	for _, flagName := range flags {
		if globalFlags[flagName] {
			continue
		}
		found := false
		for _, spec := range matched {
			for _, f := range spec.Flags {
				if f.Name == flagName {
					found = true
					break
				}
			}
			if found {
				break
			}
		}
		if !found {
			t.Fatalf("SKILL.md command example %q references unknown flag --%s on %q", span, flagName, strings.Join(cmdPath, " "))
		}
	}
}
