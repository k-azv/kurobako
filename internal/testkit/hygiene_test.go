package testkit_test

import (
	"go/ast"
	"go/parser"
	"go/token"
	"io/fs"
	"os"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"testing"
)

var (
	protectedWriteMethods = map[string]bool{
		"WithWrite":              true,
		"Transaction":            true,
		"SaveNodeConfig":         true,
		"FillEmptyNodeFromAsset": true,
		"UpdateNodePositions":    true,
		"DeleteProjectAsset":     true,
		"DeleteAsset":            true,
		"CreateProject":          true,
		"CreateCanvasNode":       true,
		"SubmitNodeTask":         true,
	}
	pngMagicPattern  = regexp.MustCompile(`(?i)\b0x89\s*,\s*0x50\s*,\s*0x4e\s*,\s*0x47\b`)
	heavyMediaTokens = []string{"3840x2160", "libvpx-vp9"}
	skipRepoDirs     = map[string]bool{
		".git":         true,
		".scratch":     true,
		"build":        true,
		"dist":         true,
		"node_modules": true,
	}
)

func repoRoot(t *testing.T) string {
	t.Helper()
	root := filepath.Clean(filepath.Join("..", ".."))
	if _, err := os.Stat(filepath.Join(root, "go.mod")); err != nil {
		t.Fatalf("locate repo root from %s: %v", root, err)
	}
	return root
}

func collectGoTestFiles(t *testing.T, root string) []string {
	t.Helper()
	var files []string
	err := filepath.WalkDir(root, func(path string, d fs.DirEntry, walkErr error) error {
		if walkErr != nil {
			return walkErr
		}
		if d.IsDir() {
			if skipRepoDirs[d.Name()] {
				return filepath.SkipDir
			}
			return nil
		}
		if strings.HasSuffix(d.Name(), "_test.go") {
			files = append(files, path)
		}
		return nil
	})
	if err != nil {
		t.Fatalf("walk Go test files: %v", err)
	}
	return files
}

func hasLineCommentMarker(fset *token.FileSet, file *ast.File, stmtLine int, marker string) bool {
	for _, group := range file.Comments {
		for _, comment := range group.List {
			line := fset.Position(comment.Pos()).Line
			if (line == stmtLine || line == stmtLine-1) && strings.Contains(comment.Text, marker) {
				return true
			}
		}
	}
	return false
}

func hasAllowDiscardErrComment(fset *token.FileSet, file *ast.File, stmtLine int) bool {
	return hasLineCommentMarker(fset, file, stmtLine, "allow-discard-err:")
}

func hasSerialMarker(file *ast.File, fn *ast.FuncDecl) bool {
	if fn.Doc != nil && strings.Contains(fn.Doc.Text(), "serial:") {
		return true
	}
	limit := fn.Body.Rbrace
	if len(fn.Body.List) > 0 {
		limit = fn.Body.List[0].Pos()
	}
	for _, group := range file.Comments {
		if group.Pos() >= fn.Body.Lbrace && group.End() <= limit && strings.Contains(group.Text(), "serial:") {
			return true
		}
	}
	return false
}

func callMethodName(expr ast.Expr) string {
	call, ok := expr.(*ast.CallExpr)
	if !ok {
		return ""
	}
	if sel, ok := call.Fun.(*ast.SelectorExpr); ok {
		return sel.Sel.Name
	}
	return ""
}

func allBlankIdent(exprs []ast.Expr) bool {
	if len(exprs) == 0 {
		return false
	}
	for _, expr := range exprs {
		ident, ok := expr.(*ast.Ident)
		if !ok || ident.Name != "_" {
			return false
		}
	}
	return true
}

func isFixtureOrTestkitFile(relPath string) bool {
	slashed := filepath.ToSlash(relPath)
	if strings.HasPrefix(slashed, "internal/testkit/") {
		return true
	}
	base := filepath.Base(slashed)
	return strings.Contains(base, "testutil") || strings.Contains(base, "fixture")
}

func TestGoTestHygiene(t *testing.T) {
	t.Parallel()
	root := repoRoot(t)
	files := collectGoTestFiles(t, root)
	fset := token.NewFileSet()

	for _, fullPath := range files {
		relPath, err := filepath.Rel(root, fullPath)
		if err != nil {
			t.Fatalf("rel path %s: %v", fullPath, err)
		}
		relSlash := filepath.ToSlash(relPath)
		srcBytes, err := os.ReadFile(fullPath)
		if err != nil {
			t.Fatalf("read %s: %v", relSlash, err)
		}
		file, err := parser.ParseFile(fset, fullPath, srcBytes, parser.ParseComments)
		if err != nil {
			t.Fatalf("parse %s: %v", relSlash, err)
		}

		openStoreCount := 0
		ast.Inspect(file, func(n ast.Node) bool {
			switch node := n.(type) {
			case *ast.AssignStmt:
				if node.Tok == token.ASSIGN && allBlankIdent(node.Lhs) && len(node.Rhs) == 1 {
					if method := callMethodName(node.Rhs[0]); protectedWriteMethods[method] {
						line := fset.Position(node.Pos()).Line
						if !hasAllowDiscardErrComment(fset, file, line) {
							t.Errorf("%s:%d: 禁止使用 _ = / _, _ = 静默丢弃写操作 %s 错误（如有合法原因请标注 // allow-discard-err:）", relSlash, line, method)
						}
					}
				}
			case *ast.ExprStmt:
				if method := callMethodName(node.X); protectedWriteMethods[method] {
					line := fset.Position(node.Pos()).Line
					if !hasAllowDiscardErrComment(fset, file, line) {
						t.Errorf("%s:%d: 禁止忽略写操作 %s 返回值（如有合法原因请标注 // allow-discard-err:）", relSlash, line, method)
					}
				}
			case *ast.CallExpr:
				if sel, ok := node.Fun.(*ast.SelectorExpr); ok {
					if pkgIdent, ok := sel.X.(*ast.Ident); ok && pkgIdent.Name == "platform" && sel.Sel.Name == "OpenStore" {
						openStoreCount++
					}
				}
			}
			return true
		})

		for _, decl := range file.Decls {
			fn, ok := decl.(*ast.FuncDecl)
			if !ok || fn.Recv != nil || fn.Body == nil {
				continue
			}
			name := fn.Name.Name
			if !strings.HasPrefix(name, "Test") || name == "TestMain" || strings.HasPrefix(name, "TestLive") {
				continue
			}
			hasParallel := false
			ast.Inspect(fn.Body, func(n ast.Node) bool {
				if expr, ok := n.(ast.Expr); ok && callMethodName(expr) == "Parallel" {
					hasParallel = true
					return false
				}
				return true
			})
			if !hasParallel && !hasSerialMarker(file, fn) {
				line := fset.Position(fn.Pos()).Line
				t.Errorf("%s:%d: 顶层测试 %s 未调用 t.Parallel()，请在函数上方或开头补充 // serial: 说明原因", relSlash, line, name)
			}
		}

		if !isFixtureOrTestkitFile(relSlash) {
			if pngMagicPattern.Match(srcBytes) {
				t.Errorf("%s: 禁止重复手写 PNG 魔数，请复用 testkit.PNG / testkit.WritePNG", relSlash)
			}
			if openStoreCount >= 4 {
				t.Errorf("%s: 单文件内联 platform.OpenStore( 达 %d 次（上限 < 4），请抽取测试夹具", relSlash, openStoreCount)
			}
		}
	}
}

func isHeavyMediaCall(call *ast.CallExpr) (string, bool) {
	isFFmpegCall := false
	switch fn := call.Fun.(type) {
	case *ast.SelectorExpr:
		if pkgIdent, ok := fn.X.(*ast.Ident); ok && pkgIdent.Name == "exec" && fn.Sel.Name == "Command" {
			isFFmpegCall = true
		}
	case *ast.Ident:
		if strings.HasPrefix(fn.Name, "runFFmpeg") {
			isFFmpegCall = true
		}
	}
	if !isFFmpegCall {
		return "", false
	}
	for _, arg := range call.Args {
		lit, ok := arg.(*ast.BasicLit)
		if !ok || lit.Kind != token.STRING {
			continue
		}
		unquoted, err := strconv.Unquote(lit.Value)
		if err != nil {
			continue
		}
		for _, tokenText := range heavyMediaTokens {
			if strings.Contains(unquoted, tokenText) {
				return tokenText, true
			}
		}
	}
	return "", false
}

func blockHasTestingShortCall(block *ast.BlockStmt) bool {
	if block == nil {
		return false
	}
	found := false
	ast.Inspect(block, func(n ast.Node) bool {
		if found {
			return false
		}
		// 仅检查当前作用域语句，避免兄弟子测试内的 testing.Short() 误掩盖未保护的重型子测试
		if call, ok := n.(*ast.CallExpr); ok && isSubtestRunCall(call) {
			return false
		}
		call, ok := n.(*ast.CallExpr)
		if !ok {
			return true
		}
		if sel, ok := call.Fun.(*ast.SelectorExpr); ok {
			if pkgIdent, ok := sel.X.(*ast.Ident); ok && pkgIdent.Name == "testing" && sel.Sel.Name == "Short" {
				found = true
				return false
			}
		}
		return true
	})
	return found
}

func isSubtestRunCall(call *ast.CallExpr) bool {
	sel, ok := call.Fun.(*ast.SelectorExpr)
	if !ok || sel.Sel.Name != "Run" || len(call.Args) != 2 {
		return false
	}
	_, ok = call.Args[1].(*ast.FuncLit)
	return ok
}

func TestHeavyMediaTestsRequireShortGuard(t *testing.T) {
	t.Parallel()
	root := repoRoot(t)
	files := collectGoTestFiles(t, root)
	fset := token.NewFileSet()

	for _, fullPath := range files {
		relPath, err := filepath.Rel(root, fullPath)
		if err != nil {
			t.Fatalf("rel path %s: %v", fullPath, err)
		}
		relSlash := filepath.ToSlash(relPath)
		srcBytes, err := os.ReadFile(fullPath)
		if err != nil {
			t.Fatalf("read %s: %v", relSlash, err)
		}
		file, err := parser.ParseFile(fset, fullPath, srcBytes, parser.ParseComments)
		if err != nil {
			t.Fatalf("parse %s: %v", relSlash, err)
		}

		var walk func(n ast.Node, guarded bool)
		walk = func(n ast.Node, guarded bool) {
			ast.Inspect(n, func(curr ast.Node) bool {
				switch node := curr.(type) {
				case *ast.FuncDecl:
					if node.Body == nil {
						return false
					}
					fnGuarded := guarded ||
						blockHasTestingShortCall(node.Body) ||
						(node.Doc != nil && strings.Contains(node.Doc.Text(), "allow-short-heavy:"))
					walk(node.Body, fnGuarded)
					return false
				case *ast.CallExpr:
					if isSubtestRunCall(node) {
						lit := node.Args[1].(*ast.FuncLit)
						subGuarded := guarded || blockHasTestingShortCall(lit.Body)
						walk(lit.Body, subGuarded)
						return false
					}
					if matched, heavy := isHeavyMediaCall(node); heavy && !guarded {
						line := fset.Position(node.Pos()).Line
						if !hasLineCommentMarker(fset, file, line, "allow-short-heavy:") {
							t.Errorf("%s:%d: 重型媒体合成（%s）未受 testing.Short() 守卫保护（如有合法原因请标注 // allow-short-heavy:）", relSlash, line, matched)
						}
					}
				}
				return true
			})
		}
		for _, decl := range file.Decls {
			if fn, ok := decl.(*ast.FuncDecl); ok {
				walk(fn, false)
			}
		}
	}
}
