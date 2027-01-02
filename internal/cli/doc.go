// Package cli 提供零 GUI 依赖的 Kurobako 纯在线命令行客户端与声明式命令注册表
//
// 职责：
//   - 维护单源声明式命令注册表（CommandSpec），统一驱动参数解析、离线 --help、discover 与 skill
//   - 提供入口分流判定（ShouldRunCLI / ExtractDesktopDataDir），确保 CLI 路径零 GUI 初始化
//   - 提供离线自发现元命令：kurobako skill 直出紧凑裸 Markdown，kurobako discover 从命令树与 Go 响应 DTO 反射导出 JSON Schema
//   - 管理本机控制通道发现、2.5s 启动竞态重试、陈旧 control.json 懒清理与禁用代理回环请求
//   - 统一输出单行紧凑 kurobako.cli/v1 JSON（支持 --pretty）、默认 0 字节 stderr 与 7 档语义退出码
//
// 核心不变量：
//   - 仅依赖 internal/controlwire 与 Go 标准库，零传递依赖 github.com/egoist/mygo
//   - 全部本地路径参数在发出控制请求前按 CLI 工作目录转换为绝对路径
//   - 桌面未运行时一律快速失败返回 desktop_not_running（退出码 3），不离线直连数据库也不拉起 GUI
//
// 公开入口：
//   - Run / Options：命令行主入口与 I/O、重试参数配置
//   - ShouldRunCLI / ShouldRunCLIForOS / ExtractDesktopDataDir / ExtractDesktopDataDirForOS：GUI/CLI 启动分流
//   - DefaultCommands / GlobalFlags / RenderHelp / RenderSkill：声明式命令树、帮助与离线指南
//   - GenerateOutputSchema / JSONSchema / SchemaOrBool：基于 Go 响应 DTO 反射生成 Draft 2020-12 JSON Schema
//   - Client / APIError：控制面 HTTP 客户端与结构化错误类型
package cli
