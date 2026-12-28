package minimax_test

import (
	"context"
	"net/http"
	"testing"
	"time"

	"github.com/k-azv/kurobako/internal/asset"
	"github.com/k-azv/kurobako/internal/generation"
	"github.com/k-azv/kurobako/internal/generation/provider/minimax"
	"github.com/k-azv/kurobako/internal/project"
	"github.com/k-azv/kurobako/internal/testkit"
)

func TestEmptyNativeBatchImageResponseFailsTaskAndUnlocksNode(t *testing.T) {
	t.Parallel()
	server, log := newRecordingServer(t, func(writer http.ResponseWriter, request *http.Request, _ []byte) {
		if request.URL.Path == "/v1/image_generation" {
			writeJSON(writer, `{"data":{}}`)
			return
		}
		writeJSON(writer, `{"data":[]}`)
	})

	migrations := append(project.Migrations(), asset.Migrations()...)
	migrations = append(migrations, generation.Migrations()...)
	store := testkit.OpenStore(t, migrations...)
	changes := testkit.NewChanges(t)
	dataDir := t.TempDir()
	service := generation.New(store, changes, dataDir)
	if err := service.Registry().RegisterLLMProtocol(newStubLLMProtocol()); err != nil {
		t.Fatal(err)
	}
	if err := minimax.Register(service.Registry(), minimax.Options{DataDir: dataDir}); err != nil {
		t.Fatal(err)
	}
	if err := service.Registry().Freeze(); err != nil {
		t.Fatal(err)
	}
	if err := service.LoadProviders(); err != nil {
		t.Fatal(err)
	}

	ctx := context.Background()
	provider, err := service.CreateProvider(ctx, generation.CreateProviderInput{
		Name: "MiniMax Empty Batch", PresetID: "minimax", BaseURL: server.URL, APIKey: "secret",
		Models: []generation.ProviderModelInput{
			{ModelID: "MiniMax-H3-Image", NodeKind: generation.NodeKindImage, Source: generation.ModelSourceBuiltin, Enabled: true},
			{ModelID: "image-01", NodeKind: generation.NodeKindImage, Source: generation.ModelSourceBuiltin, Enabled: true},
		},
	})
	if err != nil {
		t.Fatal(err)
	}
	if err := service.Start(ctx, generation.EngineOptions{GlobalSlotLimit: 4, PerProviderSlotLimit: 4}); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = service.Close() })

	cases := []struct {
		name    string
		nodeID  string
		modelID string
		params  map[string]string
	}{
		{
			name: "h3_empty_data_array", nodeID: "node-h3-empty", modelID: "MiniMax-H3-Image",
			params: map[string]string{generation.ParamKeyAspectRatio: "1:1", generation.ParamKeyResolution: "1K", "disable_prompt_enhanced": "false"},
		},
		{
			name: "v1_empty_data_object", nodeID: "node-v1-empty", modelID: "image-01",
			params: map[string]string{generation.ParamKeyAspectRatio: "1:1", "prompt_optimizer": "false"},
		},
	}

	for _, tc := range cases {
		summary, commit, err := service.SubmitTask(ctx, generation.TaskSubmission{
			ProjectID: "project-1", NodeID: tc.nodeID, NodeKind: generation.NodeKindImage,
			ProviderID: provider.ID, ModelID: tc.modelID, InputMode: "text-to-image",
			Prompt:         []asset.ArchivedPromptToken{asset.NewArchivedTextToken("empty batch test")},
			Params:         tc.params,
			CandidateCount: 4,
		})
		if err != nil {
			t.Fatalf("%s SubmitTask: %v", tc.name, err)
		}
		if summary.BatchID == "" || summary.BatchIndex != 0 {
			t.Fatalf("%s summary = %+v, want non-empty batch_id and batch_index=0", tc.name, summary)
		}
		commit()

		var rows []generation.TaskSummary
		testkit.Eventually(t, 5*time.Second, tc.name+" failed", func() bool {
			listed, getErr := service.ListBatchTasks(ctx, summary.BatchID)
			if getErr != nil || len(listed) != 4 {
				return false
			}
			for _, r := range listed {
				if r.Status != generation.TaskStatusFailed && r.Status != generation.TaskStatusUncertain {
					return false
				}
			}
			rows = listed
			return true
		})
		for _, row := range rows {
			if row.Status != generation.TaskStatusFailed ||
				row.SubmitEvidence != generation.SubmitEvidenceRejected ||
				row.ErrorCode != "empty_image_output" {
				t.Fatalf("%s sibling %d = %+v", tc.name, row.BatchIndex, row)
			}
		}
		if err := generation.EnsureNodeWritable(ctx, store, tc.nodeID); err != nil {
			t.Fatalf("%s node stayed locked: %v", tc.name, err)
		}
	}
	if log.count() != 2 {
		t.Fatalf("http request count = %d, want 2", log.count())
	}
}
