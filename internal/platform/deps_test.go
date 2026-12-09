package platform_test

import (
	"encoding/json"
	"os/exec"
	"strings"
	"testing"
)

func TestModuleDependencies(test *testing.T) {
	test.Parallel()
	out, err := exec.Command("go", "list", "-json", "../...").Output()
	if err != nil {
		test.Fatal(err)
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
			ImportPath string
			Imports    []string
		}
		if err := dec.Decode(&projectID); err != nil {
			test.Fatal(err)
		}
		const prefix = "github.com/k-azv/kurobako/internal/"
		from := strings.Split(strings.TrimPrefix(projectID.ImportPath, prefix), "/")[0]
		for _, imp := range projectID.Imports {
			if !strings.HasPrefix(imp, prefix) {
				continue
			}
			to := strings.Split(strings.TrimPrefix(imp, prefix), "/")[0]
			if from != to && !strings.Contains(" "+allowed[from]+" ", " "+to+" ") {
				test.Errorf("forbidden dependency %s -> %s", from, to)
			}
		}
	}
}
