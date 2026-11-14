# generation

按节点类型查询声明式模型能力目录，并报告参考输入与参数的兼容性

`ListModels` 与 `GetModelCapabilities` 返回输入模式、用途角色、媒体类型及参数可选值和默认值。`CheckCompatibility` 返回可展示的警告列表，由节点模块保留草稿并向界面提供反馈

当前目录声明 `text`、`image`、`video`、`audio` 四类示例型号：`demo-text` 为文本节点提供 `script` 剧本生成模式，`reference` 用途接受 `text` 与 `image` 输入；媒体节点分别由 `demo-image`、`demo-video` 与 `demo-audio` 提供声明式配置

当前 `demo-*` 型号用于配置交互演示，实际服务型号由服务适配接入时定义

验证：`go test ./internal/generation`
