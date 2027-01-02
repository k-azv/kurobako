package platform_test

import (
	"encoding/json"
	"fmt"
	"go/parser"
	"go/token"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
)

func repoRoot(t *testing.T) string {
	t.Helper()
	root, err := filepath.Abs(filepath.Join("..", ".."))
	if err != nil {
		t.Fatalf("locate repo root: %v", err)
	}
	if _, err := os.Stat(filepath.Join(root, "go.mod")); err != nil {
		t.Fatalf("locate repo root from %s: %v", root, err)
	}
	return root
}

type listedPackage struct {
	ImportPath   string
	Imports      []string
	TestImports  []string
	XTestImports []string
}

const (
	modulePrefix     = "github.com/k-azv/kurobako"
	desktopMainPkg   = modulePrefix + "/cmd/kurobako"
	internalPrefix   = modulePrefix + "/internal/"
	generationPrefix = internalPrefix + "generation"
	mygoPrefix       = "github.com/egoist/mygo"
	mygoSQLitePkg    = mygoPrefix + "/plugins/sqlite"
)

func checkModuleDependencies(packages []listedPackage) []string {
	failures := []string{}
	addFailure := func(format string, args ...any) {
		failures = append(failures, fmt.Sprintf(format, args...))
	}
	allowedLocalesImporters := map[string]bool{
		desktopMainPkg:                  true,
		modulePrefix + "/internal/node": true,
	}
	for _, pkg := range packages {
		for _, imports := range [][]string{pkg.Imports, pkg.TestImports, pkg.XTestImports} {
			for _, imp := range imports {
				if imp == modulePrefix+"/locales" && !allowedLocalesImporters[pkg.ImportPath] {
					addFailure("forbidden locales dependency %s -> %s", pkg.ImportPath, imp)
				}
			}
		}
	}
	allowed := map[string]string{
		"platform": "controlwire", "controlwire": "", "cliinstall": "", "testkit": "platform", "asset": "platform",
		"node": "asset platform generation", "project": "node platform",
		"generation": "asset platform", "library": "asset platform",
		"mediajob": "asset platform",
		"edit":     "asset platform", "search": "project node asset platform",
		"undo":    "project node asset generation platform",
		"app":     "project node asset generation library mediajob undo platform",
		"control": "app project node asset generation library mediajob undo platform controlwire",
		"cli":     "controlwire",
	}
	for _, pkg := range packages {
		if pkg.ImportPath == internalPrefix+"app" || strings.HasPrefix(pkg.ImportPath, internalPrefix+"app/") {
			for _, imp := range pkg.Imports {
				if (imp == mygoPrefix || strings.HasPrefix(imp, mygoPrefix+"/")) && imp != mygoSQLitePkg {
					addFailure("headless app package %s must not import desktop GUI package %s", pkg.ImportPath, imp)
				}
			}
		}
		if pkg.ImportPath == internalPrefix+"control" || strings.HasPrefix(pkg.ImportPath, internalPrefix+"control/") {
			for _, imp := range pkg.Imports {
				if imp == mygoPrefix || strings.HasPrefix(imp, mygoPrefix+"/") {
					addFailure("control package %s must not directly import %s", pkg.ImportPath, imp)
				}
			}
		}
		if !strings.HasPrefix(pkg.ImportPath, internalPrefix) {
			continue
		}
		from := strings.Split(strings.TrimPrefix(pkg.ImportPath, internalPrefix), "/")[0]
		for _, imp := range pkg.Imports {
			if !strings.HasPrefix(imp, internalPrefix) {
				continue
			}
			to := strings.Split(strings.TrimPrefix(imp, internalPrefix), "/")[0]
			if from != to && !strings.Contains(" "+allowed[from]+" ", " "+to+" ") {
				addFailure("forbidden dependency %s -> %s", from, to)
			}
		}
	}
	llmPrefix := generationPrefix + "/llm"
	conformancePrefix := generationPrefix + "/conformance"
	generationSubpackage := func(imp string) (string, bool) {
		if !strings.HasPrefix(imp, generationPrefix+"/") {
			return "", false
		}
		return strings.TrimPrefix(imp, generationPrefix+"/"), true
	}
	for _, pkg := range packages {
		for _, imp := range pkg.Imports {
			rel, isSubpackage := generationSubpackage(imp)
			switch {
			case pkg.ImportPath == generationPrefix && isSubpackage:
				addFailure("generation core root %s must not import generation subpackage %s", pkg.ImportPath, imp)
			case (pkg.ImportPath == llmPrefix || strings.HasPrefix(pkg.ImportPath, llmPrefix+"/")) && isSubpackage &&
				imp != generationPrefix && imp != llmPrefix && !strings.HasPrefix(imp, llmPrefix+"/"):
				addFailure("llm package %s must not import generation implementation package %s", pkg.ImportPath, imp)
			case isMediaProviderPackage(pkg.ImportPath) && isSubpackage && imp != generationPrefix:
				provider := mediaProviderOf(pkg.ImportPath)
				targetProvider := mediaProviderOf(imp)
				if targetProvider == "" || targetProvider != provider {
					addFailure("media provider package %s must not import generation subpackage %s", pkg.ImportPath, imp)
				}
			}
			if imp == conformancePrefix || strings.HasPrefix(imp, conformancePrefix+"/") {
				addFailure("production package %s must not import conformance package %s", pkg.ImportPath, imp)
			}
			if pkg.ImportPath != desktopMainPkg && isSubpackage {
				owner := generationSubpackageOwner(rel)
				if owner != "conformance" {
					allowedSelf := pkg.ImportPath == generationPrefix+"/"+owner || strings.HasPrefix(pkg.ImportPath, generationPrefix+"/"+owner+"/")
					if !allowedSelf {
						addFailure("package %s must not import implementation subpackage %s", pkg.ImportPath, imp)
					}
				}
			}
		}
	}
	return failures
}

func generationSubpackageOwner(rel string) string {
	parts := strings.Split(rel, "/")
	if parts[0] == "provider" && len(parts) >= 2 && parts[1] != "" {
		return "provider/" + parts[1]
	}
	return parts[0]
}

func mediaProviderOf(importPath string) string {
	prefix := generationPrefix + "/provider/"
	if !strings.HasPrefix(importPath, prefix) {
		return ""
	}
	return strings.Split(strings.TrimPrefix(importPath, prefix), "/")[0]
}

func isMediaProviderPackage(importPath string) bool {
	return mediaProviderOf(importPath) != ""
}

func TestModuleDependencies(test *testing.T) {
	test.Parallel()
	cmd := exec.Command("go", "list", "-json", "./...")
	cmd.Dir = repoRoot(test)
	out, err := cmd.Output()
	if err != nil {
		test.Fatal(err)
	}
	dec := json.NewDecoder(strings.NewReader(string(out)))
	packages := []listedPackage{}
	for dec.More() {
		var pkg listedPackage
		if err := dec.Decode(&pkg); err != nil {
			test.Fatal(err)
		}
		packages = append(packages, pkg)
	}
	for _, failure := range checkModuleDependencies(packages) {
		test.Error(failure)
	}
}

func TestModuleDependencyRules(t *testing.T) {
	t.Parallel()
	nodePackage := internalPrefix + "node"
	projectPackage := internalPrefix + "project"
	llmPrefix := generationPrefix + "/llm"
	providerPrefix := generationPrefix + "/provider/minimax"
	otherProviderPrefix := generationPrefix + "/provider/otherprovider"
	conformancePrefix := generationPrefix + "/conformance"
	base := []listedPackage{
		{ImportPath: desktopMainPkg, Imports: []string{internalPrefix + "app", internalPrefix + "control", internalPrefix + "cli", internalPrefix + "controlwire", generationPrefix, llmPrefix, providerPrefix}},
		{ImportPath: internalPrefix + "platform", Imports: []string{internalPrefix + "controlwire"}},
		{ImportPath: internalPrefix + "controlwire"},
		{ImportPath: internalPrefix + "cliinstall"},
		{ImportPath: internalPrefix + "control", Imports: []string{internalPrefix + "app", internalPrefix + "controlwire", internalPrefix + "platform", generationPrefix}},
		{ImportPath: internalPrefix + "cli", Imports: []string{internalPrefix + "controlwire"}},
		{ImportPath: internalPrefix + "app", Imports: []string{projectPackage, nodePackage, internalPrefix + "asset", generationPrefix, internalPrefix + "library", internalPrefix + "mediajob", internalPrefix + "undo", internalPrefix + "platform", mygoSQLitePkg}},
		{ImportPath: internalPrefix + "mediajob", Imports: []string{internalPrefix + "asset", internalPrefix + "platform"}},
		{ImportPath: generationPrefix, Imports: []string{internalPrefix + "asset", internalPrefix + "platform"}},
		{ImportPath: llmPrefix, Imports: []string{generationPrefix, internalPrefix + "platform", internalPrefix + "asset"}},
		{ImportPath: providerPrefix, Imports: []string{generationPrefix, internalPrefix + "asset", internalPrefix + "platform"}},
		{ImportPath: providerPrefix + "/sub", Imports: []string{generationPrefix, providerPrefix}},
		{ImportPath: llmPrefix + "/sub", Imports: []string{generationPrefix, llmPrefix}},
		{ImportPath: nodePackage, Imports: []string{generationPrefix, internalPrefix + "asset", internalPrefix + "platform"}, TestImports: []string{conformancePrefix}},
		{ImportPath: conformancePrefix, Imports: []string{generationPrefix, internalPrefix + "platform"}},
	}
	if failures := checkModuleDependencies(base); len(failures) != 0 {
		t.Fatalf("allowed synthetic graph failed: %v", failures)
	}
	cases := []struct {
		name string
		want string
		pkg  listedPackage
	}{
		{"G1 root imports llm", "generation core root", listedPackage{ImportPath: generationPrefix, Imports: []string{llmPrefix}}},
		{"G1 root imports provider", "generation core root", listedPackage{ImportPath: generationPrefix, Imports: []string{providerPrefix}}},
		{"G2 llm imports provider", "llm package", listedPackage{ImportPath: llmPrefix, Imports: []string{providerPrefix}}},
		{"G2 llm imports conformance", "llm package", listedPackage{ImportPath: llmPrefix, Imports: []string{conformancePrefix}}},
		{"G3 provider imports llm", "media provider package", listedPackage{ImportPath: providerPrefix, Imports: []string{llmPrefix}}},
		{"G3 provider imports other provider", "media provider package", listedPackage{ImportPath: providerPrefix, Imports: []string{otherProviderPrefix}}},
		{"G3 provider imports conformance", "media provider package", listedPackage{ImportPath: providerPrefix, Imports: []string{conformancePrefix}}},
		{"G4 node imports conformance", "must not import conformance package", listedPackage{ImportPath: nodePackage, Imports: []string{conformancePrefix}}},
		{"G5 node imports llm", "must not import implementation subpackage", listedPackage{ImportPath: nodePackage, Imports: []string{llmPrefix}}},
		{"G5 project imports provider", "must not import implementation subpackage", listedPackage{ImportPath: projectPackage, Imports: []string{providerPrefix}}},
		{"G5 app imports llm", "must not import implementation subpackage", listedPackage{ImportPath: internalPrefix + "app", Imports: []string{llmPrefix}}},
		{"G5 app imports provider", "must not import implementation subpackage", listedPackage{ImportPath: internalPrefix + "app", Imports: []string{providerPrefix}}},
		{"app imports testkit", "forbidden dependency app -> testkit", listedPackage{ImportPath: internalPrefix + "app", Imports: []string{internalPrefix + "testkit"}}},
		{"app imports locales", "forbidden locales dependency", listedPackage{ImportPath: internalPrefix + "app", Imports: []string{modulePrefix + "/locales"}}},
		{"app imports mygo gui", "must not import desktop GUI package", listedPackage{ImportPath: internalPrefix + "app", Imports: []string{mygoPrefix}}},
		{"app imports mygo i18n", "must not import desktop GUI package", listedPackage{ImportPath: internalPrefix + "app", Imports: []string{mygoPrefix + "/i18n"}}},
		{"mediajob imports generation", "forbidden dependency mediajob -> generation", listedPackage{ImportPath: internalPrefix + "mediajob", Imports: []string{generationPrefix}}},
		{"mediajob imports node", "forbidden dependency mediajob -> node", listedPackage{ImportPath: internalPrefix + "mediajob", Imports: []string{nodePackage}}},
		{"mediajob imports project", "forbidden dependency mediajob -> project", listedPackage{ImportPath: internalPrefix + "mediajob", Imports: []string{projectPackage}}},
		{"mediajob imports undo", "forbidden dependency mediajob -> undo", listedPackage{ImportPath: internalPrefix + "mediajob", Imports: []string{internalPrefix + "undo"}}},
		{"mediajob imports locales", "forbidden locales dependency", listedPackage{ImportPath: internalPrefix + "mediajob", Imports: []string{modulePrefix + "/locales"}}},
		{"controlwire imports platform", "forbidden dependency controlwire -> platform", listedPackage{ImportPath: internalPrefix + "controlwire", Imports: []string{internalPrefix + "platform"}}},
		{"cliinstall imports platform", "forbidden dependency cliinstall -> platform", listedPackage{ImportPath: internalPrefix + "cliinstall", Imports: []string{internalPrefix + "platform"}}},
		{"cli imports platform", "forbidden dependency cli -> platform", listedPackage{ImportPath: internalPrefix + "cli", Imports: []string{internalPrefix + "platform"}}},
		{"control imports cli", "forbidden dependency control -> cli", listedPackage{ImportPath: internalPrefix + "control", Imports: []string{internalPrefix + "cli"}}},
		{"control imports mygo", "must not directly import", listedPackage{ImportPath: internalPrefix + "control", Imports: []string{mygoPrefix}}},
		{"control imports mygo sqlite", "must not directly import", listedPackage{ImportPath: internalPrefix + "control", Imports: []string{mygoSQLitePkg}}},
		{"control imports locales", "forbidden locales dependency", listedPackage{ImportPath: internalPrefix + "control", Imports: []string{modulePrefix + "/locales"}}},
		{"control imports provider", "must not import implementation subpackage", listedPackage{ImportPath: internalPrefix + "control", Imports: []string{providerPrefix}}},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			packages := append([]listedPackage(nil), base...)
			packages = append(packages, tc.pkg)
			failures := checkModuleDependencies(packages)
			found := false
			for _, failure := range failures {
				if strings.Contains(failure, tc.want) {
					found = true
					break
				}
			}
			if !found {
				t.Fatalf("expected failure containing %q, got %v", tc.want, failures)
			}
		})
	}
}

func TestNoCGO(t *testing.T) {
	t.Parallel()
	root := repoRoot(t)
	runGoList := func(cgoEnabled string, args ...string) []byte {
		cmd := exec.Command("go", args...)
		cmd.Dir = root
		env := make([]string, 0, len(os.Environ())+1)
		for _, entry := range os.Environ() {
			if !strings.HasPrefix(entry, "CGO_ENABLED=") {
				env = append(env, entry)
			}
		}
		cmd.Env = append(env, "CGO_ENABLED="+cgoEnabled)
		out, err := cmd.Output()
		if err != nil {
			t.Fatalf("go %s (CGO_ENABLED=%s): %v", strings.Join(args, " "), cgoEnabled, err)
		}
		return out
	}

	// 1. 仓内全部源码即使在 CGO_ENABLED=1 下也不得含 CgoFiles 或导入 "C"
	dec := json.NewDecoder(strings.NewReader(string(runGoList("1", "list", "-json", "./..."))))
	for dec.More() {
		var pkg struct {
			ImportPath  string
			CgoFiles    []string
			Imports     []string
			TestImports []string
		}
		if err := dec.Decode(&pkg); err != nil {
			t.Fatalf("decode go list output: %v", err)
		}
		if len(pkg.CgoFiles) > 0 {
			t.Errorf("源码与发布产物严禁引入 CGO 依赖: %s 含 CgoFiles %v", pkg.ImportPath, pkg.CgoFiles)
		}
		for _, imports := range [][]string{pkg.Imports, pkg.TestImports} {
			for _, imp := range imports {
				if imp == "C" {
					t.Errorf("源码与发布产物严禁引入 CGO 依赖: %s 导入 \"C\"", pkg.ImportPath)
				}
			}
		}
	}

	// 2. 全量传递依赖图在 CGO_ENABLED=0 下须无 CgoFiles、无 "C" 导入且无构建错误
	depDec := json.NewDecoder(strings.NewReader(string(runGoList("0", "list", "-deps", "-json", "./..."))))
	for depDec.More() {
		var pkg struct {
			ImportPath string
			Standard   bool
			CgoFiles   []string
			Imports    []string
			Error      *struct{ Err string }
		}
		if err := depDec.Decode(&pkg); err != nil {
			t.Fatalf("decode go list -deps output: %v", err)
		}
		if pkg.Standard {
			continue
		}
		if pkg.Error != nil {
			t.Errorf("依赖包无法在 CGO_ENABLED=0 下解析: %s (%s)", pkg.ImportPath, pkg.Error.Err)
		}
		if len(pkg.CgoFiles) > 0 {
			t.Errorf("依赖图在 CGO_ENABLED=0 下包含 CGO 文件: %s %v", pkg.ImportPath, pkg.CgoFiles)
		}
		for _, imp := range pkg.Imports {
			if imp == "C" {
				t.Errorf("依赖图在 CGO_ENABLED=0 下导入 \"C\": %s", pkg.ImportPath)
			}
		}
	}
}

func assertPackageDocGo(t *testing.T, root, relativePackage string) {
	t.Helper()
	docPath := filepath.Join(root, "internal", relativePackage, "doc.go")
	file, err := parser.ParseFile(token.NewFileSet(), docPath, nil, parser.ParseComments)
	if err != nil {
		t.Fatalf("解析 %s: %v", docPath, err)
	}
	if file.Doc == nil || strings.TrimSpace(file.Doc.Text()) == "" {
		t.Errorf("领域包 internal/%s 缺少非空 doc.go 包注释", relativePackage)
	}
}

func TestNoTransitiveMyGo(t *testing.T) {
	t.Parallel()
	root := repoRoot(t)
	targets := []string{"./internal/controlwire/...", "./internal/cliinstall/...", "./internal/cli/...", "./cmd/cli/..."}
	args := append([]string{"list", "-deps", "-json"}, targets...)
	cmd := exec.Command("go", args...)
	cmd.Dir = root
	out, err := cmd.Output()
	if err != nil {
		t.Fatalf("go %s: %v", strings.Join(args, " "), err)
	}
	dec := json.NewDecoder(strings.NewReader(string(out)))
	checked := 0
	for dec.More() {
		var pkg struct {
			ImportPath string
			Standard   bool
		}
		if err := dec.Decode(&pkg); err != nil {
			t.Fatalf("decode go list -deps output: %v", err)
		}
		if pkg.Standard {
			continue
		}
		checked++
		if pkg.ImportPath == mygoPrefix || strings.HasPrefix(pkg.ImportPath, mygoPrefix+"/") {
			t.Errorf("CLI/controlwire transitive dependencies must not include %s", pkg.ImportPath)
		}
	}
	if checked == 0 {
		t.Fatal("expected non-zero checked packages in TestNoTransitiveMyGo")
	}
}

func TestDomainPackageDocGo(t *testing.T) {
	t.Parallel()
	root := repoRoot(t)
	domains := []string{"app", "project", "node", "asset", "library", "generation", "mediajob", "undo", "controlwire", "cliinstall", "control", "cli"}
	for _, domain := range domains {
		t.Run(domain, func(t *testing.T) {
			t.Parallel()
			assertPackageDocGo(t, root, domain)
		})
	}
	generationRoot := filepath.Join(root, "internal", "generation")
	var subpackages []string
	err := filepath.WalkDir(generationRoot, func(path string, entry os.DirEntry, walkErr error) error {
		if walkErr != nil {
			return walkErr
		}
		if !entry.IsDir() {
			return nil
		}
		if path == generationRoot {
			return nil
		}
		if strings.HasPrefix(entry.Name(), ".") {
			return filepath.SkipDir
		}
		dirEntries, err := os.ReadDir(path)
		if err != nil {
			return err
		}
		hasGoFile := false
		for _, item := range dirEntries {
			if !item.IsDir() && strings.HasSuffix(item.Name(), ".go") {
				hasGoFile = true
				break
			}
		}
		if hasGoFile {
			rel, err := filepath.Rel(filepath.Join(root, "internal"), path)
			if err != nil {
				return err
			}
			subpackages = append(subpackages, filepath.ToSlash(rel))
		}
		return nil
	})
	if err != nil {
		t.Fatalf("walk internal/generation: %v", err)
	}
	if len(subpackages) == 0 {
		t.Fatal("expected generation subpackages with doc.go")
	}
	for _, relative := range subpackages {
		t.Run(relative, func(t *testing.T) {
			t.Parallel()
			assertPackageDocGo(t, root, relative)
		})
	}
}
