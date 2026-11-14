# generation

按节点类型查询声明式模型能力目录，并报告参考输入与参数的兼容性

`ListModels` 与 `GetModelCapabilities` 返回输入模式、用途角色、媒体类型、数量上限及参数可选值和默认值。`CheckCompatibility` 返回可展示的警告列表，包含类型与用途不兼容、参数不兼容及兼容参考数量超限；节点模块保留草稿并向界面提供反馈

当前目录声明 `text`、`image`、`video`、`audio` 四类示例型号：`demo-text` 为文本节点提供 `script` 剧本生成模式，`reference` 用途接受 `text` 与 `image` 输入；媒体节点分别由 `demo-image`、`demo-video` 与 `demo-audio` 提供声明式配置

`InputMode.Limits` 按媒体类型声明输入数量上限，无媒体限制时为空对象，JSON 不以 `null` 返回。`CheckCompatibility` 只统计当前用途实际兼容的输入，超过对应 `Limits` 时返回 `图片参考数量 N 超出上限 M` 形式的警告；已报类型或用途不兼容的输入不重复计入超限。`demo-video` 保持 `text-to-video` 为首个默认模式，并提供 `omni-reference` 全能参考模式，其 `reference` 用途接受 `text`、`image`、`video`、`audio`

当前 `demo-*` 型号用于配置交互演示，实际服务型号由服务适配接入时定义

验证：`go test ./internal/generation`
