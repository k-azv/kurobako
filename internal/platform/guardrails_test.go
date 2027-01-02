package platform_test

import (
	"fmt"
	"go/ast"
	"go/parser"
	"go/token"
	"io/fs"
	"os"
	"path/filepath"
	"reflect"
	"regexp"
	"sort"
	"strconv"
	"strings"
	"sync"
	"testing"
	"unicode"
)

type parsedGoPackage struct {
	importPath string
	relDir     string
	name       string
	exported   map[string]string // name -> decl kind
	unexported map[string]string // name -> decl kind
	jsonTags   map[string]bool   // json field names declared on exported structs
	types      map[string]parsedTypeDecl
	methods    map[string][]parsedMethod // receiver type name -> exported methods
	funcs      map[string]parsedFunc     // package-level func name -> sig
}

type parsedTypeDecl struct {
	spec    *ast.TypeSpec
	imports map[string]string // local alias -> import path
}

type parsedMethod struct {
	name    string
	decl    *ast.FuncDecl
	imports map[string]string
}

type parsedFunc struct {
	decl    *ast.FuncDecl
	imports map[string]string
}

type repoPackagesCacheEntry struct {
	once     sync.Once
	byImport map[string]*parsedGoPackage
	byName   map[string][]*parsedGoPackage
	err      error
}

var (
	repoPackagesCacheMu sync.Mutex
	repoPackagesCache   = map[string]*repoPackagesCacheEntry{}
)

func loadRepoPackages(t *testing.T, root string) (map[string]*parsedGoPackage, map[string][]*parsedGoPackage) {
	t.Helper()
	repoPackagesCacheMu.Lock()
	entry := repoPackagesCache[root]
	if entry == nil {
		entry = &repoPackagesCacheEntry{}
		repoPackagesCache[root] = entry
	}
	repoPackagesCacheMu.Unlock()

	entry.once.Do(func() {
		entry.byImport, entry.byName, entry.err = parseRepoPackages(root)
	})
	if entry.err != nil {
		t.Fatalf("load repo packages %s: %v", root, entry.err)
	}
	return entry.byImport, entry.byName
}

func parseRepoPackages(root string) (map[string]*parsedGoPackage, map[string][]*parsedGoPackage, error) {
	byImport := map[string]*parsedGoPackage{}
	byName := map[string][]*parsedGoPackage{}

	parseDir := func(dir, importPath, relDir string) error {
		entries, err := os.ReadDir(dir)
		if err != nil {
			return fmt.Errorf("read dir %s: %w", dir, err)
		}
		fset := token.NewFileSet()
		var pkg *parsedGoPackage
		for _, entry := range entries {
			if entry.IsDir() || !strings.HasSuffix(entry.Name(), ".go") || strings.HasSuffix(entry.Name(), "_test.go") {
				continue
			}
			fullPath := filepath.Join(dir, entry.Name())
			file, err := parser.ParseFile(fset, fullPath, nil, 0)
			if err != nil {
				return fmt.Errorf("parse %s: %w", fullPath, err)
			}
			if pkg == nil {
				pkg = &parsedGoPackage{
					importPath: importPath,
					relDir:     relDir,
					name:       file.Name.Name,
					exported:   map[string]string{},
					unexported: map[string]string{},
					jsonTags:   map[string]bool{},
					types:      map[string]parsedTypeDecl{},
					methods:    map[string][]parsedMethod{},
					funcs:      map[string]parsedFunc{},
				}
			}
			imports := fileImportMap(file)
			for _, decl := range file.Decls {
				switch d := decl.(type) {
				case *ast.FuncDecl:
					name := d.Name.Name
					if name == "_" || name == "init" {
						continue
					}
					if d.Recv == nil || len(d.Recv.List) == 0 {
						pkg.funcs[name] = parsedFunc{decl: d, imports: imports}
						recordSymbol(pkg, name, "func")
					} else {
						recvName := receiverTypeName(d.Recv.List[0].Type)
						recordSymbol(pkg, name, "method")
						if recvName != "" && ast.IsExported(name) {
							pkg.methods[recvName] = append(pkg.methods[recvName], parsedMethod{
								name: name, decl: d, imports: imports,
							})
						}
					}
				case *ast.GenDecl:
					for _, spec := range d.Specs {
						switch s := spec.(type) {
						case *ast.TypeSpec:
							pkg.types[s.Name.Name] = parsedTypeDecl{spec: s, imports: imports}
							recordSymbol(pkg, s.Name.Name, "type")
							if ast.IsExported(s.Name.Name) {
								if st, ok := s.Type.(*ast.StructType); ok && st.Fields != nil {
									for _, field := range st.Fields.List {
										tag, ok := parseJSONTag(field.Tag)
										if !ok || tag == "-" {
											continue
										}
										if jsonName, _, _ := strings.Cut(tag, ","); jsonName != "" {
											pkg.jsonTags[jsonName] = true
										}
									}
								}
							}
						case *ast.ValueSpec:
							kind := "var"
							if d.Tok == token.CONST {
								kind = "const"
							}
							for _, ident := range s.Names {
								if ident.Name == "_" {
									continue
								}
								recordSymbol(pkg, ident.Name, kind)
							}
						}
					}
				}
			}
		}
		if pkg == nil {
			return nil
		}
		byImport[importPath] = pkg
		if strings.HasPrefix(importPath, internalPrefix) {
			byName[pkg.name] = append(byName[pkg.name], pkg)
		}
		return nil
	}

	walkTree := func(baseName string) error {
		baseDir := filepath.Join(root, baseName)
		if _, err := os.Stat(baseDir); os.IsNotExist(err) {
			return nil
		}
		err := filepath.WalkDir(baseDir, func(path string, entry fs.DirEntry, walkErr error) error {
			if walkErr != nil {
				return walkErr
			}
			if !entry.IsDir() {
				return nil
			}
			if strings.HasPrefix(entry.Name(), ".") || entry.Name() == "testdata" {
				return filepath.SkipDir
			}
			rel, err := filepath.Rel(root, path)
			if err != nil {
				return err
			}
			relSlash := filepath.ToSlash(rel)
			return parseDir(path, modulePrefix+"/"+relSlash, relSlash)
		})
		if err != nil {
			return fmt.Errorf("walk %s/: %w", baseName, err)
		}
		return nil
	}
	if err := walkTree("cmd"); err != nil {
		return nil, nil, err
	}
	if err := walkTree("internal"); err != nil {
		return nil, nil, err
	}
	return byImport, byName, nil
}

func recordSymbol(pkg *parsedGoPackage, name, kind string) {
	if ast.IsExported(name) {
		pkg.exported[name] = kind
	} else {
		pkg.unexported[name] = kind
	}
}

func fileImportMap(file *ast.File) map[string]string {
	imports := map[string]string{}
	for _, spec := range file.Imports {
		path, err := strconv.Unquote(spec.Path.Value)
		if err != nil {
			continue
		}
		alias := filepath.Base(path)
		if spec.Name != nil {
			if spec.Name.Name == "_" || spec.Name.Name == "." {
				continue
			}
			alias = spec.Name.Name
		}
		imports[alias] = path
	}
	return imports
}

func receiverTypeName(expr ast.Expr) string {
	switch t := expr.(type) {
	case *ast.Ident:
		return t.Name
	case *ast.StarExpr:
		return receiverTypeName(t.X)
	case *ast.IndexExpr:
		return receiverTypeName(t.X)
	case *ast.IndexListExpr:
		return receiverTypeName(t.X)
	default:
		return ""
	}
}

func extractInlineCodeSpans(markdown string) []struct {
	line int
	code string
} {
	var spans []struct {
		line int
		code string
	}
	lines := strings.Split(markdown, "\n")
	inFence := false
	fenceChar := byte(0)
	fenceLen := 0
	for i, line := range lines {
		trimmed := strings.TrimLeft(line, " \t")
		if len(trimmed) >= 3 && (trimmed[0] == '`' || trimmed[0] == '~') {
			ch := trimmed[0]
			n := 0
			for n < len(trimmed) && trimmed[n] == ch {
				n++
			}
			if n >= 3 {
				if !inFence {
					inFence = true
					fenceChar = ch
					fenceLen = n
					continue
				}
				if ch == fenceChar && n >= fenceLen && strings.TrimSpace(trimmed[n:]) == "" {
					inFence = false
					continue
				}
			}
		}
		if inFence {
			continue
		}
		pos := 0
		for pos < len(line) {
			start := strings.IndexByte(line[pos:], '`')
			if start < 0 {
				break
			}
			start += pos
			tickEnd := start
			for tickEnd < len(line) && line[tickEnd] == '`' {
				tickEnd++
			}
			tickLen := tickEnd - start
			search := tickEnd
			closePos := -1
			for search < len(line) {
				idx := strings.IndexByte(line[search:], '`')
				if idx < 0 {
					break
				}
				idx += search
				end := idx
				for end < len(line) && line[end] == '`' {
					end++
				}
				if end-idx == tickLen {
					closePos = idx
					break
				}
				search = end
			}
			if closePos < 0 {
				pos = tickEnd
				continue
			}
			spans = append(spans, struct {
				line int
				code string
			}{line: i + 1, code: line[tickEnd:closePos]})
			pos = closePos + tickLen
		}
	}
	return spans
}

func isIdentChar(b byte) bool {
	return (b >= 'a' && b <= 'z') || (b >= 'A' && b <= 'Z') || (b >= '0' && b <= '9') || b == '_'
}

func isIdentStart(b byte) bool {
	return (b >= 'a' && b <= 'z') || (b >= 'A' && b <= 'Z') || b == '_'
}

func extractStandaloneIdent(code string) string {
	trimmed := strings.TrimSpace(code)
	if len(trimmed) == 0 || !isIdentStart(trimmed[0]) {
		return ""
	}
	end := 1
	for end < len(trimmed) && isIdentChar(trimmed[end]) {
		end++
	}
	rest := trimmed[end:]
	if rest == "" || (rest[0] == '(' && rest[len(rest)-1] == ')') {
		return trimmed[:end]
	}
	return ""
}

func scanQualifiedIdentifiers(code string) [][2]string {
	var qualified [][2]string
	i := 0
	for i < len(code) {
		if !isIdentStart(code[i]) {
			i++
			continue
		}
		start := i
		for i < len(code) && isIdentChar(code[i]) {
			i++
		}
		end := i
		prev := byte(0)
		if start > 0 {
			prev = code[start-1]
		}
		next := byte(0)
		if end < len(code) {
			next = code[end]
		}
		// Skip flags, paths, or chained suffixes attached to /, -, or a preceding dot.
		if prev == '.' || prev == '/' || prev == '-' || next != '.' {
			continue
		}
		if end+1 < len(code) && isIdentStart(code[end+1]) {
			j := end + 1
			for j < len(code) && isIdentChar(code[j]) {
				j++
			}
			after := byte(0)
			if j < len(code) {
				after = code[j]
			}
			if after != '.' && after != '/' && after != '-' {
				qualified = append(qualified, [2]string{code[start:end], code[end+1 : j]})
			}
			i = j
		}
	}
	return qualified
}

func TestModuleReadmeSymbols(t *testing.T) {
	t.Parallel()
	root := repoRoot(t)
	byImport, byName := loadRepoPackages(t, root)

	var readmes []string
	err := filepath.WalkDir(filepath.Join(root, "internal"), func(path string, entry fs.DirEntry, walkErr error) error {
		if walkErr != nil {
			return walkErr
		}
		if !entry.IsDir() && entry.Name() == "README.md" {
			readmes = append(readmes, path)
		}
		return nil
	})
	if err != nil {
		t.Fatalf("walk internal/ READMEs: %v", err)
	}
	sort.Strings(readmes)
	if len(readmes) == 0 {
		t.Fatal("expected internal/*/README.md files")
	}

	for _, readmePath := range readmes {
		relReadme, _ := filepath.Rel(root, readmePath)
		relDir := filepath.ToSlash(filepath.Dir(relReadme))
		pkgImport := modulePrefix + "/" + relDir
		pkg := byImport[pkgImport]
		if pkg == nil {
			t.Errorf("%s: no Go package found in %s", filepath.ToSlash(relReadme), relDir)
			continue
		}
		data, err := os.ReadFile(readmePath)
		if err != nil {
			t.Fatalf("read %s: %v", readmePath, err)
		}
		for _, span := range extractInlineCodeSpans(string(data)) {
			for _, pair := range scanQualifiedIdentifiers(span.code) {
				pkgName, sym := pair[0], pair[1]
				if len(sym) == 0 || !unicode.IsUpper(rune(sym[0])) {
					continue
				}
				targets := byName[pkgName]
				if len(targets) != 1 {
					continue
				}
				target := targets[0]
				if _, ok := target.exported[sym]; !ok {
					t.Errorf("%s:%d: %s.%s does not exist as an exported symbol in %s",
						filepath.ToSlash(relReadme), span.line, pkgName, sym, target.relDir)
				}
			}
			if ident := extractStandaloneIdent(span.code); ident != "" && !pkg.jsonTags[ident] {
				if kind, ok := pkg.unexported[ident]; ok {
					t.Errorf("%s:%d: references unexported %s %q declared in %s",
						filepath.ToSlash(relReadme), span.line, kind, ident, relDir)
				}
			}
		}
	}
}

var snakeCaseJSONName = regexp.MustCompile(`^[a-z][a-z0-9_]*$`)

func TestWireStructJSONTags(t *testing.T) {
	t.Parallel()
	root := repoRoot(t)
	byImport, _ := loadRepoPackages(t, root)
	mainPkg := byImport[desktopMainPkg]
	if mainPkg == nil {
		t.Fatal("failed to load cmd/kurobako main package")
	}

	bindingsPath := filepath.Join(root, "cmd", "kurobako", "bindings.go")
	fset := token.NewFileSet()
	bindingsFile, err := parser.ParseFile(fset, bindingsPath, nil, 0)
	if err != nil {
		t.Fatalf("parse cmd/kurobako/bindings.go: %v", err)
	}
	bindingsImports := fileImportMap(bindingsFile)

	var rootTypes []wireTypeRef
	bindServicesParams := map[string]ast.Expr{}
	for _, decl := range bindingsFile.Decls {
		switch d := decl.(type) {
		case *ast.FuncDecl:
			if d.Name.Name != "bindServices" {
				continue
			}
			if d.Type.Params != nil {
				for _, field := range d.Type.Params.List {
					for _, name := range field.Names {
						bindServicesParams[name.Name] = field.Type
					}
				}
			}
			ast.Inspect(d.Body, func(n ast.Node) bool {
				call, ok := n.(*ast.CallExpr)
				if !ok || !isPkgCall(call, bindingsImports, mygoPrefix, "BindAs") {
					return true
				}
				if len(call.Args) != 2 {
					t.Errorf("cmd/kurobako/bindings.go: unexpected BindAs arg count %d", len(call.Args))
					return true
				}
				recvName := resolveBoundReceiverType(t, mainPkg, bindServicesParams, call.Args[1])
				if recvName == "" {
					t.Errorf("cmd/kurobako/bindings.go:%d: could not resolve BindAs receiver type", fset.Position(call.Pos()).Line)
					return true
				}
				methods := mainPkg.methods[recvName]
				if len(methods) == 0 {
					t.Errorf("cmd/kurobako/bindings.go: bound receiver %s has no exported methods", recvName)
					return true
				}
				for _, m := range methods {
					if m.decl.Type.Params != nil {
						for _, field := range m.decl.Type.Params.List {
							if isContextType(field.Type, m.imports) {
								continue
							}
							rootTypes = append(rootTypes, wireTypeRef{
								pkg:     mainPkg,
								imports: m.imports,
								expr:    field.Type,
								origin:  fmt.Sprintf("%s.%s param", recvName, m.name),
							})
						}
					}
					if m.decl.Type.Results != nil {
						for _, field := range m.decl.Type.Results.List {
							if isErrorType(field.Type) {
								continue
							}
							rootTypes = append(rootTypes, wireTypeRef{
								pkg:     mainPkg,
								imports: m.imports,
								expr:    field.Type,
								origin:  fmt.Sprintf("%s.%s result", recvName, m.name),
							})
						}
					}
				}
				return true
			})
		case *ast.GenDecl:
			if d.Tok != token.VAR {
				continue
			}
			for _, spec := range d.Specs {
				vs, ok := spec.(*ast.ValueSpec)
				if !ok {
					continue
				}
				for _, val := range vs.Values {
					call, ok := val.(*ast.CallExpr)
					if !ok {
						continue
					}
					switch fun := call.Fun.(type) {
					case *ast.IndexExpr:
						if isPkgSelector(fun.X, bindingsImports, mygoPrefix, "NewEvent") {
							rootTypes = append(rootTypes, wireTypeRef{
								pkg:     mainPkg,
								imports: bindingsImports,
								expr:    fun.Index,
								origin:  "mygo.NewEvent",
							})
						}
					}
				}
			}
		}
	}
	if len(rootTypes) == 0 {
		t.Fatal("discovered zero wire types in cmd/kurobako/bindings.go")
	}

	controlwirePkg := byImport[internalPrefix+"controlwire"]
	if controlwirePkg == nil {
		t.Fatal("failed to load internal/controlwire package")
	}
	controlwireDTOCount := 0
	for name, td := range controlwirePkg.types {
		if !ast.IsExported(name) {
			continue
		}
		if _, ok := td.spec.Type.(*ast.StructType); !ok {
			continue
		}
		controlwireDTOCount++
		rootTypes = append(rootTypes, wireTypeRef{
			pkg:     controlwirePkg,
			imports: td.imports,
			expr:    &ast.Ident{Name: name},
			origin:  "internal/controlwire." + name,
		})
	}
	if controlwireDTOCount == 0 {
		t.Fatal("discovered zero wire DTO structs in internal/controlwire")
	}

	checker := wireTagChecker{
		byImport: byImport,
		visited:  map[string]bool{},
		failures: map[string]bool{},
	}
	for _, ref := range rootTypes {
		checker.walkExpr(ref.pkg, ref.imports, ref.expr, ref.origin)
	}
	t.Logf("checked %d wire types across %d entry refs (%d controlwire DTOs)", len(checker.visited), len(rootTypes), controlwireDTOCount)
	var sorted []string
	for msg := range checker.failures {
		sorted = append(sorted, msg)
	}
	sort.Strings(sorted)
	for _, msg := range sorted {
		t.Error(msg)
	}
}

type wireTypeRef struct {
	pkg     *parsedGoPackage
	imports map[string]string
	expr    ast.Expr
	origin  string
}

func isPkgSelector(expr ast.Expr, imports map[string]string, wantImport, wantName string) bool {
	sel, ok := expr.(*ast.SelectorExpr)
	if !ok {
		return false
	}
	ident, ok := sel.X.(*ast.Ident)
	if !ok {
		return false
	}
	return imports[ident.Name] == wantImport && sel.Sel.Name == wantName
}

func isPkgCall(call *ast.CallExpr, imports map[string]string, wantImport, wantName string) bool {
	return isPkgSelector(call.Fun, imports, wantImport, wantName)
}

func isContextType(expr ast.Expr, imports map[string]string) bool {
	return isPkgSelector(expr, imports, "context", "Context")
}

func isErrorType(expr ast.Expr) bool {
	ident, ok := expr.(*ast.Ident)
	return ok && ident.Name == "error"
}

func resolveBoundReceiverType(t *testing.T, mainPkg *parsedGoPackage, params map[string]ast.Expr, expr ast.Expr) string {
	t.Helper()
	switch e := expr.(type) {
	case *ast.CompositeLit:
		return receiverTypeName(e.Type)
	case *ast.UnaryExpr:
		if e.Op == token.AND {
			return resolveBoundReceiverType(t, mainPkg, params, e.X)
		}
	case *ast.Ident:
		if pType, ok := params[e.Name]; ok {
			return receiverTypeName(pType)
		}
	case *ast.CallExpr:
		if fnIdent, ok := e.Fun.(*ast.Ident); ok {
			if fn, ok := mainPkg.funcs[fnIdent.Name]; ok && fn.decl.Type.Results != nil && len(fn.decl.Type.Results.List) > 0 {
				return receiverTypeName(fn.decl.Type.Results.List[0].Type)
			}
		}
	}
	return ""
}

type wireTagChecker struct {
	byImport map[string]*parsedGoPackage
	visited  map[string]bool
	failures map[string]bool
}

func (c *wireTagChecker) walkExpr(pkg *parsedGoPackage, imports map[string]string, expr ast.Expr, origin string) {
	switch e := expr.(type) {
	case *ast.StarExpr:
		c.walkExpr(pkg, imports, e.X, origin)
	case *ast.ArrayType:
		c.walkExpr(pkg, imports, e.Elt, origin)
	case *ast.MapType:
		c.walkExpr(pkg, imports, e.Key, origin)
		c.walkExpr(pkg, imports, e.Value, origin)
	case *ast.StructType:
		c.walkStructFields(pkg, imports, e, origin, origin)
	case *ast.SelectorExpr:
		ident, ok := e.X.(*ast.Ident)
		if !ok {
			return
		}
		targetImport, ok := imports[ident.Name]
		if !ok {
			return
		}
		targetPkg := c.byImport[targetImport]
		if targetPkg == nil {
			return
		}
		c.walkNamedType(targetPkg, e.Sel.Name, origin)
	case *ast.Ident:
		c.walkNamedType(pkg, e.Name, origin)
	case *ast.IndexExpr:
		c.walkExpr(pkg, imports, e.X, origin)
		c.walkExpr(pkg, imports, e.Index, origin)
	case *ast.IndexListExpr:
		c.walkExpr(pkg, imports, e.X, origin)
		for _, idx := range e.Indices {
			c.walkExpr(pkg, imports, idx, origin)
		}
	}
}

func (c *wireTagChecker) walkNamedType(pkg *parsedGoPackage, name, origin string) {
	key := pkg.importPath + "." + name
	if c.visited[key] {
		return
	}
	td, ok := pkg.types[name]
	if !ok {
		return
	}
	c.visited[key] = true
	label := pkg.relDir + "." + name
	if pkg.relDir == "." {
		label = "main." + name
	}
	if st, ok := td.spec.Type.(*ast.StructType); ok {
		c.walkStructFields(pkg, td.imports, st, label, origin)
		return
	}
	c.walkExpr(pkg, td.imports, td.spec.Type, label)
}

func (c *wireTagChecker) walkStructFields(pkg *parsedGoPackage, imports map[string]string, st *ast.StructType, label, origin string) {
	if st.Fields == nil {
		return
	}
	for _, field := range st.Fields.List {
		tag, hasJSON := parseJSONTag(field.Tag)
		if hasJSON && tag == "-" {
			continue
		}
		if len(field.Names) == 0 {
			if hasJSON {
				jsonName, _, _ := strings.Cut(tag, ",")
				if jsonName != "" && !snakeCaseJSONName.MatchString(jsonName) {
					c.failures[fmt.Sprintf("%s (via %s): embedded field json tag %q is not snake_case", label, origin, tag)] = true
				}
			}
			c.walkExpr(pkg, imports, field.Type, origin)
			continue
		}
		for _, name := range field.Names {
			if !ast.IsExported(name.Name) {
				continue
			}
			if !hasJSON {
				c.failures[fmt.Sprintf("%s.%s (via %s): missing explicit json tag", label, name.Name, origin)] = true
			} else {
				jsonName, _, _ := strings.Cut(tag, ",")
				if !snakeCaseJSONName.MatchString(jsonName) {
					c.failures[fmt.Sprintf("%s.%s (via %s): json tag %q is not snake_case", label, name.Name, origin, tag)] = true
				}
			}
			c.walkExpr(pkg, imports, field.Type, origin)
		}
	}
}

func parseJSONTag(lit *ast.BasicLit) (string, bool) {
	if lit == nil {
		return "", false
	}
	unquoted, err := strconv.Unquote(lit.Value)
	if err != nil {
		return "", false
	}
	return reflect.StructTag(unquoted).Lookup("json")
}
