package generation

import "testing"

func mustOK(t *testing.T, err error) {
	t.Helper()
	if err != nil {
		t.Fatal(err)
	}
}

func registerInternalTestRegistry(t *testing.T, service *Service) {
	t.Helper()
	mustOK(t, service.Registry().RegisterPreset(Preset{
		ID: "minimax", Name: "MiniMax", DefaultSiteID: "cn",
		Sites: []PresetSite{
			{ID: "cn", BaseURL: "https://api.minimaxi.com"},
			{ID: "intl", BaseURL: "https://api.minimax.io"},
		},
		SupportedNodeKinds: []string{},
	}))
	mustOK(t, service.Registry().Freeze())
}

func BuildProjectTasksSnapshotQueryForTest(liveNodeIDsSubquery string) string {
	return buildProjectTasksSnapshotQuery(liveNodeIDsSubquery)
}

func BuildListTasksQueryForTest(filter TaskListFilter) (string, []any) {
	return buildListTasksQuery(filter)
}

func BuildListTasksCountQueryForTest(filter TaskListFilter) (string, []any) {
	return buildListTasksCountQuery(filter)
}

func TestReasoningEffortFromParamsAcceptsAllCanonicalLevels(t *testing.T) {
	t.Parallel()
	for _, want := range AllReasoningEfforts {
		got := reasoningEffortFromParams(map[string]string{ParamKeyReasoningEffort: string(want)})
		if got != want {
			t.Fatalf("reasoningEffortFromParams(%q) = %q, want %q", want, got, want)
		}
	}
	if got := reasoningEffortFromParams(map[string]string{ParamKeyReasoningEffort: "unknown"}); got != ReasoningEffortOff {
		t.Fatalf("unknown reasoningEffortFromParams = %q, want off", got)
	}
}
