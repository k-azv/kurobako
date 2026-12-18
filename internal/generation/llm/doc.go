// Package llm 实现四套标准 LLM 流式协议与仅面向文本模型的 models.dev 元数据装饰层
//
// 公开入口：
//   - Register 一次性向全局 generation.Registry 注册 llm/openai_chat、llm/openai_responses、llm/anthropic_messages、llm/google_gemini 与 models.dev 装饰器
//   - NewModelsDevCatalog 构造基于内嵌压缩快照与独立缓存文件 models_dev_cache.json 的文本模型元数据查询器
//
// 核心不变量：
//   - LLMProtocol.Stream 产出 EventTextDelta、EventReasoningDelta、EventKeepalive 与 EventDone 四类事件，思考增量绝不拼入正文
//   - 四套协议出站请求绝不发送 temperature 与 top_p，未收到协议级完成信号即遇 EOF 一律返回不可重试 stream_truncated
//   - ReasoningEnabled 关闭思考时不发送推理字段；开启思考时严格按 2026 SOTA 协议序列化（off 时 OpenAI/DeepSeek/GLM/Qwen/Anthropic 显式禁用、Gemini 省略 thinkingConfig，正向 6 档原样透传、禁用旧式 budget_tokens 与 thinkingBudget）
//   - 所有出站请求经 platform.WrapCredentialScopedClient 守卫，第三方 CDN 首跳与跨源重定向均剥离凭据
//   - models.dev 缓存文件与主配置物理隔离，损坏时静默忽略并回退内嵌快照，后台刷新永不阻塞启动或生成
package llm
