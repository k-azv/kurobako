package conformance

import (
	"net/http"

	"github.com/k-azv/kurobako/internal/asset"
	"github.com/k-azv/kurobako/internal/generation"
)

// Reporter 仅暴露驱动上报所需的失败接口，*testing.T 天然满足
type Reporter interface {
	Helper()
	Errorf(format string, args ...any)
}

// MediaPayloadCase 登记一组核心真实路径的出站 HTTP 载荷断言
// Inputs 中的 Open 回调会在双语与重定向守卫重跑中重复调用，须每次返回新的读取器
type MediaPayloadCase struct {
	Name      string
	ModelID   string // 可选：覆盖发往远端的模型 ID；为空时模型绑定取 ModelID、协议绑定取 ProtocolID
	InputMode string
	Params    map[string]string
	Prompt    []asset.ArchivedPromptToken
	Inputs    []generation.MediaInput
	Check     func(requests []RecordedRequest) error
}

// InvalidExtraCase 验证非法输入组合被登记协议的 ExtraValidator 拦截
type InvalidExtraCase struct {
	Name       string
	Binding    string // 必填 canonical model/* 或 protocol/*
	ModelID    string
	InputMode  string
	Prompt     []generation.PromptToken
	Params     map[string]string
	Inputs     []generation.Input
	ExpectCode string // 可选：要求拦截问题中包含该稳定错误码
}

// VendorSuiteConfig 配置单个厂商或全量媒体注册表的 Conformance 用例
// ModelPayloadChecks / ProtocolPayloadChecks 的键为 canonical 绑定：model/<vendor>/<model_id> 与 protocol/<vendor>/<protocol_id>
type VendorSuiteConfig struct {
	VendorID              string
	Handler               http.Handler
	ModelPayloadChecks    map[string][]MediaPayloadCase
	ProtocolPayloadChecks map[string][]MediaPayloadCase
	InvalidExtraCases     []InvalidExtraCase
	HasFileUploader       func(purpose string) bool
}

type LLMProtocolCase struct {
	Name    string
	Request generation.LLMRequest
	Check   func(result LLMCaseResult) error
}

type LLMCaseResult struct {
	Events   []generation.StreamEvent
	Err      error
	Requests []RecordedRequest
}

type TextMetadataCase struct {
	Name         string
	ModelID      string
	WantFound    bool
	WantMetadata generation.TextModelMetadata
}

// LLMSuiteConfig 的 ProtocolChecks 键为 canonical 绑定 llm/<protocol>
type LLMSuiteConfig struct {
	Handler        http.Handler
	ProtocolChecks map[string][]LLMProtocolCase
	MetadataChecks []TextMetadataCase
}

type capabilityTarget struct {
	Binding  string
	Kind     generation.BindingKind
	ModelID  string
	Caps     generation.Capabilities
	Protocol generation.MediaProtocol
}

func blockingIssues(issues []generation.ValidationIssue) []generation.ValidationIssue {
	blocking := make([]generation.ValidationIssue, 0, len(issues))
	for _, issue := range issues {
		if issue.Severity == "warning" {
			continue
		}
		blocking = append(blocking, issue)
	}
	return blocking
}

func fileUploaderFunc(cfg VendorSuiteConfig) func(purpose string) bool {
	if cfg.HasFileUploader != nil {
		return cfg.HasFileUploader
	}
	return func(string) bool { return false }
}

// RunVendorSuite 执行媒体厂商注册表与能力的全部 Conformance 门禁
func RunVendorSuite(t Reporter, reg *generation.Registry, cfg VendorSuiteConfig) {
	t.Helper()
	if reg == nil {
		t.Errorf("conformance: vendor suite registry is nil")
		return
	}
	if err := reg.Freeze(); err != nil {
		t.Errorf("conformance: registry freeze failed: %v", err)
		return
	}
	targets := collectVendorTargets(t, reg, cfg.VendorID)
	checkVendorSchema(t, reg, targets)
	checkVendorRegistrations(t, reg, cfg, targets)
	harness := newLoopbackHarness(cfg.Handler)
	defer harness.close()
	verifyDirectCredentialGuard(t, harness)
	checkVendorParamReaderAndParity(t, harness, targets, cfg)
	checkVendorInvalidExtraCases(t, reg, cfg)
	checkVendorPayloadCases(t, harness, targets, cfg)
	checkVendorLocaleInvariance(t, harness, targets, cfg)
}

// RunLLMSuite 执行标准 LLM 协议的流式、载荷、错误分类、探针与元数据 Conformance 门禁
func RunLLMSuite(t Reporter, reg *generation.Registry, cfg LLMSuiteConfig) {
	t.Helper()
	if reg == nil {
		t.Errorf("conformance: llm suite registry is nil")
		return
	}
	if err := reg.Freeze(); err != nil {
		t.Errorf("conformance: registry freeze failed: %v", err)
		return
	}
	protocols := reg.LLMProtocols()
	for _, protocol := range protocols {
		binding := generation.LLMBinding(protocol.Spec().ProtocolID).String()
		if len(cfg.ProtocolChecks[binding]) == 0 {
			t.Errorf("conformance: missing LLM ProtocolChecks fixture registration for %s", binding)
		}
	}
	for binding := range cfg.ProtocolChecks {
		if _, ok := reg.LLMProtocol(binding); !ok {
			t.Errorf("conformance: LLM ProtocolChecks key %q is not registered", binding)
		}
	}
	harness := newLoopbackHarness(cfg.Handler)
	defer harness.close()
	verifyDirectCredentialGuard(t, harness)
	for _, protocol := range protocols {
		checkLLMProtocol(t, harness, protocol, cfg)
	}
	checkTextMetadataCases(t, reg, cfg.MetadataChecks)
}
