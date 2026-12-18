// Package conformance 提供共享的契约一致性测试驱动器，仅允许被 *_test.go 导入
//
// 驱动器不含独立 build tag，默认随 go test -short ./... 在纯内存与回环 HTTP 上秒级执行：
//   - RunProviderSuite 校验媒体供应商的 Registry 与 Schema 自检、PayloadCase 漏登记硬拦截、仅统计 Submit 阶段的 ParamReader 零死参数与禁读未声明参数、校验-提交一致、出站载荷断言、跨源凭据守卫与中英文逐字节一致
//   - RunLLMSuite 校验每条 llm/* 协议的夹具登记、四类流事件覆盖、stream_truncated 与错误分类覆盖、无 temperature/top_p、推理开关矩阵、多模态图片输入、Prober 只读性与凭据守卫
//
// 驱动器通过 Reporter（*testing.T 天然满足）上报违规，便于负例测试用 spy 捕获阻断结果
// 双语出站一致性检查会切换进程级 i18n locale，调用方测试须标记为串行（不能 t.Parallel）
package conformance
