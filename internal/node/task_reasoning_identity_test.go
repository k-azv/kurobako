package node_test

import (
	"context"
	"iter"
	"sync"
	"testing"

	"github.com/k-azv/kurobako/internal/asset"
	"github.com/k-azv/kurobako/internal/generation"
	"github.com/k-azv/kurobako/internal/generation/llm"
	"github.com/k-azv/kurobako/internal/node"
	"github.com/k-azv/kurobako/internal/testkit"
)

type capturingLLMProtocol struct {
	id       string
	mu       sync.Mutex
	requests []generation.LLMRequest
}

func (protocol *capturingLLMProtocol) Spec() generation.LLMProtocolSpec {
	return generation.LLMProtocolSpec{ProtocolID: protocol.id, DisplayName: "Capturing Text"}
}

func (protocol *capturingLLMProtocol) Stream(
	_ context.Context,
	_ generation.Connection,
	request generation.LLMRequest,
) iter.Seq2[generation.StreamEvent, error] {
	return func(yield func(generation.StreamEvent, error) bool) {
		protocol.mu.Lock()
		protocol.requests = append(protocol.requests, request)
		protocol.mu.Unlock()
		if !yield(generation.StreamEvent{Kind: generation.EventTextDelta, Text: "已冻结"}, nil) {
			return
		}
		yield(generation.StreamEvent{Kind: generation.EventDone, FinishReason: generation.FinishReasonStop}, nil)
	}
}

func (protocol *capturingLLMProtocol) lastRequest() (generation.LLMRequest, bool) {
	protocol.mu.Lock()
	defer protocol.mu.Unlock()
	if len(protocol.requests) == 0 {
		return generation.LLMRequest{}, false
	}
	return protocol.requests[len(protocol.requests)-1], true
}

func newReasoningIdentityFixture(
	t *testing.T,
	options generation.EngineOptions,
	protocol generation.LLMProtocol,
) *taskEngineFixture {
	t.Helper()
	ctx := context.Background()
	store := testkit.OpenStore(t, allNodeMigrations()...)
	media := testkit.NewMediaServer(t)
	changes := testkit.NewChanges(t)
	assets := asset.New(store, changes, media)
	dataDir := t.TempDir()
	catalog := generation.New(store, changes, dataDir)
	if _, err := llm.Register(catalog.Registry(), llm.Options{DataDir: dataDir}); err != nil {
		t.Fatal(err)
	}
	if err := catalog.Registry().RegisterLLMProtocol(protocol); err != nil {
		t.Fatal(err)
	}
	if err := catalog.Registry().Freeze(); err != nil {
		t.Fatal(err)
	}
	if err := catalog.LoadProviders(); err != nil {
		t.Fatal(err)
	}
	nodes := node.New(store, assets, changes, catalog)
	catalog.AttachAssets(assets)
	outcomeBuilder := node.NewOutcomeStatementBuilder(nodes)
	catalog.AttachOutcomeStatementBuilder(outcomeBuilder)
	catalog.AttachRetryNodeVerifier(outcomeBuilder)
	catalog.AttachLiveNodeLister(outcomeBuilder)
	assets.RegisterUsageChecker(nodes)
	assets.RegisterUsageChecker(catalog)
	if err := catalog.Start(ctx, options); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = catalog.Close() })
	return &taskEngineFixture{ctx: ctx, store: store, changes: changes, media: media, assets: assets, nodes: nodes, catalog: catalog}
}

func TestTextTaskFreezesReasoningModelIDAcrossSameAsMutation(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	gate := newNodeClaimGate()
	t.Cleanup(gate.releaseAll)
	protocol := &capturingLLMProtocol{id: "capture_chat"}
	f := newReasoningIdentityFixture(t, hookOptions(gate), protocol)

	provider, err := f.catalog.CreateProvider(ctx, generation.CreateProviderInput{
		Name: "冻结推理身份账号", BaseURL: "http://127.0.0.1:1", APIKey: "freeze-key",
		Models: []generation.ProviderModelInput{{
			ModelID: "vip-writer", NodeKind: generation.NodeKindText, Source: generation.ModelSourceManual,
			Enabled: true, Binding: "llm/" + protocol.id,
			Text: &generation.TextModelInput{SameAs: "deepseek-3.2"},
		}},
	})
	if err != nil {
		t.Fatal(err)
	}
	target, err := f.nodes.CreateNodeForTest(ctx, "project", "text")
	if err != nil {
		t.Fatal(err)
	}
	model := f.catalog.ResolveModelForNode(ctx, provider.ID, "vip-writer", generation.NodeKindText)
	if model.Status != generation.ResolvedModelStatusAvailable {
		t.Fatalf("resolved model = %#v", model)
	}
	config, err := f.nodes.GetNodeConfig(ctx, target.ID)
	if err != nil {
		t.Fatal(err)
	}
	config.ProviderID, config.ModelID, config.InputMode = provider.ID, "vip-writer", "script"
	config.Prompt = promptTokens("推理身份冻结")
	config.Params = generation.DefaultParamValues(model.Capabilities, "script")
	if _, err := f.nodes.SaveNodeConfig(ctx, target.ID, config); err != nil {
		t.Fatal(err)
	}
	task, err := f.nodes.SubmitNodeTask(ctx, target.ID)
	if err != nil {
		t.Fatal(err)
	}
	waitNodeClaim(t, gate, task.ID)

	if _, err := f.catalog.UpdateProvider(ctx, generation.UpdateProviderInput{
		ID: provider.ID, Name: provider.Name, BaseURL: "http://127.0.0.1:1",
		APIKeyMode: generation.UpdateAPIKeyModeKeep,
		Models: []generation.ProviderModelInput{{
			ModelID: "vip-writer", NodeKind: generation.NodeKindText, Source: generation.ModelSourceManual,
			Enabled: true, Binding: "llm/" + protocol.id,
			Text: &generation.TextModelInput{SameAs: "qwen3-6-35b"},
		}},
	}); err != nil {
		t.Fatalf("update same_as during in-flight task: %v", err)
	}

	gate.release(task.ID)
	finished := waitForTask(t, f.catalog, task.ID, func(summary generation.TaskSummary) bool {
		return summary.Status == generation.TaskStatusSucceeded || summary.Status == generation.TaskStatusFailed
	})
	if finished.Status != generation.TaskStatusSucceeded {
		t.Fatalf("finished task = %#v", finished)
	}
	request, ok := protocol.lastRequest()
	if !ok {
		t.Fatal("no outbound LLMRequest captured")
	}
	if request.ModelID != "vip-writer" || request.ReasoningModelID != "deepseek-3.2" {
		t.Fatalf("captured LLMRequest = %#v", request)
	}
}
