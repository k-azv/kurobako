package cli

import (
	"context"
	_ "embed"
	"fmt"
	"io"
	"reflect"
	"sort"
	"strings"

	"github.com/k-azv/kurobako/internal/controlwire"
)

//go:embed SKILL.md
var embeddedSkillMarkdown string

type DiscoverArg struct {
	Name        string `json:"name"`
	Description string `json:"description"`
	Required    bool   `json:"required"`
	Variadic    bool   `json:"variadic,omitempty"`
}

type DiscoverFlag struct {
	Name        string   `json:"name"`
	Short       string   `json:"short,omitempty"`
	ValueName   string   `json:"value_name,omitempty"`
	Kind        string   `json:"kind"`
	Description string   `json:"description"`
	Required    bool     `json:"required"`
	Default     string   `json:"default,omitempty"`
	Enum        []string `json:"enum,omitempty"`
	Path        bool     `json:"path,omitempty"`
}

type DiscoverOutputVariant struct {
	When         string      `json:"when"`
	OutputSchema *JSONSchema `json:"output_schema"`
}

type DiscoverCommandIndexItem struct {
	Path     string `json:"path"`
	Summary  string `json:"summary"`
	Offline  bool   `json:"offline"`
	Mutating bool   `json:"mutating"`
}

type DiscoverCommandDetail struct {
	Path           string                  `json:"path"`
	Summary        string                  `json:"summary"`
	Description    string                  `json:"description,omitempty"`
	Offline        bool                    `json:"offline"`
	Mutating       bool                    `json:"mutating"`
	Args           []DiscoverArg           `json:"args,omitempty"`
	Flags          []DiscoverFlag          `json:"flags,omitempty"`
	OutputFormat   string                  `json:"output_format"`
	OutputSchema   *JSONSchema             `json:"output_schema,omitempty"`
	OutputVariants []DiscoverOutputVariant `json:"output_variants,omitempty"`
}

type DiscoverResult struct {
	CLIVersion     string                     `json:"cli_version"`
	EnvelopeSchema string                     `json:"envelope_schema"`
	Query          string                     `json:"query,omitempty"`
	GlobalFlags    []DiscoverFlag             `json:"global_flags,omitempty"`
	ExitCodes      []controlwire.ExitCodeSpec `json:"exit_codes,omitempty"`
	ErrorCodes     []controlwire.ErrorSpec    `json:"error_codes,omitempty"`
	Commands       []DiscoverCommandIndexItem `json:"commands,omitempty"`
	Details        []DiscoverCommandDetail    `json:"details,omitempty"`
}

func metaCommands() []*CommandSpec {
	return []*CommandSpec{
		skillCommand(),
		discoverCommand(),
	}
}

func skillCommand() *CommandSpec {
	return &CommandSpec{
		Path:      []string{"skill"},
		Summary:   "Print compact agent usage guide as raw Markdown (offline)",
		Offline:   true,
		RawOutput: true,
		Run: func(_ context.Context, inv *Invocation) (any, []string, error) {
			_, err := io.WriteString(inv.Stdout, RenderSkill(DefaultCommands()))
			return nil, nil, err
		},
	}
}

// RenderSkill 拼装静态核心契约与运行时命令目录，输出无 YAML frontmatter 的裸 Markdown
func RenderSkill(specs []*CommandSpec) string {
	var b strings.Builder
	b.WriteString(strings.TrimSpace(embeddedSkillMarkdown))
	b.WriteString("\n\n## Global Flags\n")
	for _, f := range GlobalFlags() {
		b.WriteString("- ")
		if f.Short != "" {
			b.WriteString("-")
			b.WriteString(f.Short)
			b.WriteString(", ")
		}
		b.WriteString("--")
		b.WriteString(f.Name)
		if f.Kind != FlagBool {
			name := f.ValueName
			if name == "" {
				name = "value"
			}
			b.WriteString(" <")
			b.WriteString(name)
			b.WriteString(">")
		}
		b.WriteString(": ")
		b.WriteString(f.Description)
		b.WriteByte('\n')
	}
	b.WriteString("\n## Command Catalog\n")
	for _, spec := range sortedCommands(specs) {
		b.WriteString(strings.Join(spec.Path, " "))
		b.WriteString(": ")
		b.WriteString(spec.Summary)
		b.WriteByte('\n')
	}
	return b.String()
}

func discoverCommand() *CommandSpec {
	return &CommandSpec{
		Path:    []string{"discover"},
		Summary: "Inspect CLI contract, exit/error codes, args, flags, and output JSON Schemas (offline)",
		Args: []ArgSpec{
			{Name: "path", Description: "Optional domain or command path to drill down into", Variadic: true},
		},
		Flags: []FlagSpec{
			{Name: "all", Kind: FlagBool, Description: "Export full args, flags, and output schemas for all commands"},
		},
		Offline:      true,
		ResponseType: reflect.TypeFor[DiscoverResult](),
		Run: func(_ context.Context, inv *Invocation) (any, []string, error) {
			all := inv.Bool("all")
			if all && len(inv.Args) > 0 {
				return nil, nil, invalidArgsError("Flag --all cannot be combined with a command path.", "Usage: kurobako discover --all")
			}
			specs := sortedCommands(DefaultCommands())
			if all {
				details, err := buildDiscoverDetails(specs)
				if err != nil {
					return nil, nil, err
				}
				return DiscoverResult{
					CLIVersion:     inv.Version,
					EnvelopeSchema: controlwire.EnvelopeSchema,
					GlobalFlags:    toDiscoverFlags(GlobalFlags()),
					ExitCodes:      controlwire.ExitCodeSpecs(),
					ErrorCodes:     controlwire.ErrorSpecs(),
					Commands:       buildDiscoverIndex(specs),
					Details:        details,
				}, nil, nil
			}
			if len(inv.Args) == 0 {
				return DiscoverResult{
					CLIVersion:     inv.Version,
					EnvelopeSchema: controlwire.EnvelopeSchema,
					ExitCodes:      controlwire.ExitCodeSpecs(),
					ErrorCodes:     controlwire.ErrorSpecs(),
					Commands:       buildDiscoverIndex(specs),
				}, nil, nil
			}
			matched := filterCommandsByPath(specs, inv.Args)
			if len(matched) == 0 {
				query := strings.Join(inv.Args, " ")
				apiErr, _ := controlwire.ResolveError(
					controlwire.CodeUnknownCommand,
					nil,
					nil,
					fmt.Sprintf("Unknown command path %q.", query),
					"Run 'kurobako discover' to list available command paths.",
				)
				return nil, nil, &APIError{Payload: apiErr}
			}
			details, err := buildDiscoverDetails(matched)
			if err != nil {
				return nil, nil, err
			}
			return DiscoverResult{
				CLIVersion:     inv.Version,
				EnvelopeSchema: controlwire.EnvelopeSchema,
				Query:          strings.Join(inv.Args, " "),
				GlobalFlags:    toDiscoverFlags(GlobalFlags()),
				Details:        details,
			}, nil, nil
		},
	}
}

func sortedCommands(specs []*CommandSpec) []*CommandSpec {
	out := append([]*CommandSpec(nil), specs...)
	sort.Slice(out, func(i, j int) bool {
		return strings.Join(out[i].Path, " ") < strings.Join(out[j].Path, " ")
	})
	return out
}

func filterCommandsByPath(specs []*CommandSpec, path []string) []*CommandSpec {
	var exact []*CommandSpec
	var prefix []*CommandSpec
	for _, spec := range specs {
		if len(spec.Path) == len(path) && hasPathPrefix(spec.Path, path) {
			exact = append(exact, spec)
		} else if len(spec.Path) > len(path) && hasPathPrefix(spec.Path, path) {
			prefix = append(prefix, spec)
		}
	}
	if len(exact) > 0 {
		return exact
	}
	return prefix
}

func buildDiscoverIndex(specs []*CommandSpec) []DiscoverCommandIndexItem {
	items := make([]DiscoverCommandIndexItem, 0, len(specs))
	for _, spec := range specs {
		items = append(items, DiscoverCommandIndexItem{
			Path:     strings.Join(spec.Path, " "),
			Summary:  spec.Summary,
			Offline:  spec.Offline,
			Mutating: isMutatingCommand(spec),
		})
	}
	return items
}

func buildDiscoverDetails(specs []*CommandSpec) ([]DiscoverCommandDetail, error) {
	details := make([]DiscoverCommandDetail, 0, len(specs))
	for _, spec := range specs {
		detail := DiscoverCommandDetail{
			Path:         strings.Join(spec.Path, " "),
			Summary:      spec.Summary,
			Description:  spec.Description,
			Offline:      spec.Offline,
			Mutating:     isMutatingCommand(spec),
			Args:         toDiscoverArgs(spec.Args),
			Flags:        toDiscoverFlags(spec.Flags),
			OutputFormat: "json",
		}
		if spec.RawOutput {
			detail.OutputFormat = "markdown"
		} else {
			schema, err := GenerateOutputSchema(spec.ResponseType)
			if err != nil {
				return nil, fmt.Errorf("command %q: %w", detail.Path, err)
			}
			detail.OutputSchema = schema
			for _, variant := range spec.ResponseVariants {
				variantSchema, err := GenerateOutputSchema(variant.Type)
				if err != nil {
					return nil, fmt.Errorf("command %q variant %q: %w", detail.Path, variant.When, err)
				}
				detail.OutputVariants = append(detail.OutputVariants, DiscoverOutputVariant{
					When:         variant.When,
					OutputSchema: variantSchema,
				})
			}
		}
		details = append(details, detail)
	}
	return details, nil
}

func toDiscoverArgs(args []ArgSpec) []DiscoverArg {
	if len(args) == 0 {
		return nil
	}
	out := make([]DiscoverArg, 0, len(args))
	for _, a := range args {
		out = append(out, DiscoverArg{
			Name:        a.Name,
			Description: a.Description,
			Required:    a.Required,
			Variadic:    a.Variadic,
		})
	}
	return out
}

func toDiscoverFlags(flags []FlagSpec) []DiscoverFlag {
	if len(flags) == 0 {
		return nil
	}
	out := make([]DiscoverFlag, 0, len(flags))
	for _, f := range flags {
		out = append(out, DiscoverFlag{
			Name:        f.Name,
			Short:       f.Short,
			ValueName:   f.ValueName,
			Kind:        flagKindName(f.Kind),
			Description: f.Description,
			Required:    f.Required,
			Default:     f.Default,
			Enum:        f.Enum,
			Path:        f.Path,
		})
	}
	return out
}

func flagKindName(k FlagKind) string {
	switch k {
	case FlagBool:
		return "bool"
	case FlagString:
		return "string"
	case FlagInt:
		return "int"
	case FlagFloat:
		return "float"
	case FlagStringSlice:
		return "string_slice"
	default:
		return "string"
	}
}

func isMutatingCommand(spec *CommandSpec) bool {
	if len(spec.Path) == 0 {
		return false
	}
	switch spec.Path[len(spec.Path)-1] {
	case "create", "update", "duplicate", "export", "delete",
		"ungroup", "add", "remove", "select", "submit",
		"extract-frame", "cancel", "abandon", "import", "save":
		return true
	default:
		return false
	}
}
