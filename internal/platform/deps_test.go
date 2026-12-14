package platform_test

import (
	"encoding/json"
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

func TestModuleDependencies(test *testing.T) {
	test.Parallel()
	cmd := exec.Command("go", "list", "-json", "./...")
	cmd.Dir = repoRoot(test)
	out, err := cmd.Output()
	if err != nil {
		test.Fatal(err)
	}
	const modulePrefix = "github.com/k-azv/kurobako"
	const internalPrefix = modulePrefix + "/internal/"
	allowedLocalesImporters := map[string]bool{
		modulePrefix:                    true,
		modulePrefix + "/internal/node": true,
	}
	allowed := map[string]string{
		"platform": "", "testkit": "platform", "asset": "platform",
		"node": "asset platform generation", "project": "node platform",
		"generation": "asset platform", "library": "asset platform",
		"edit": "asset platform", "search": "project node asset platform",
		"undo": "project node asset generation platform",
	}
	dec := json.NewDecoder(strings.NewReader(string(out)))
	for dec.More() {
		var projectID struct {
			ImportPath   string
			Imports      []string
			TestImports  []string
			XTestImports []string
		}
		if err := dec.Decode(&projectID); err != nil {
			test.Fatal(err)
		}
		for _, imports := range [][]string{projectID.Imports, projectID.TestImports, projectID.XTestImports} {
			for _, imp := range imports {
				if imp == modulePrefix+"/locales" && !allowedLocalesImporters[projectID.ImportPath] {
					test.Errorf("forbidden locales dependency %s -> %s", projectID.ImportPath, imp)
				}
			}
		}
		if !strings.HasPrefix(projectID.ImportPath, internalPrefix) {
			continue
		}
		from := strings.Split(strings.TrimPrefix(projectID.ImportPath, internalPrefix), "/")[0]
		for _, imp := range projectID.Imports {
			if !strings.HasPrefix(imp, internalPrefix) {
				continue
			}
			to := strings.Split(strings.TrimPrefix(imp, internalPrefix), "/")[0]
			if from != to && !strings.Contains(" "+allowed[from]+" ", " "+to+" ") {
				test.Errorf("forbidden dependency %s -> %s", from, to)
			}
		}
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

func TestDomainPackageDocGo(t *testing.T) {
	t.Parallel()
	root := repoRoot(t)
	domains := []string{"project", "node", "asset", "library", "generation", "undo"}
	for _, domain := range domains {
		t.Run(domain, func(t *testing.T) {
			t.Parallel()
			docPath := filepath.Join(root, "internal", domain, "doc.go")
			file, err := parser.ParseFile(token.NewFileSet(), docPath, nil, parser.ParseComments)
			if err != nil {
				t.Fatalf("解析 %s: %v", docPath, err)
			}
			if file.Doc == nil || strings.TrimSpace(file.Doc.Text()) == "" {
				t.Errorf("领域包 internal/%s 缺少非空 doc.go 包注释", domain)
			}
		})
	}
}
