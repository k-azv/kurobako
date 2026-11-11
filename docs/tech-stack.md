# 技术栈

本文集中记录前期讨论中已确认的关键技术选择、用途和待落实内容。系统结构与协作关系见 [系统架构](architecture.md)

## 已确认的技术选择

| 技术 | 用途 | 待落实内容 |
|---|---|---|
| MyGo | 桌面窗口、应用生命周期、系统原生 WebView 承载、类型化绑定与本地系统能力（保留后续按需混用 MyGo Native UI 的空间） | 构建、打包、Linux WebKitGTK 硬件加速配置及目标平台集成 |
| Go | 业务模块、持久化、任务调度、媒体流服务及 CLI 后台实现 | 模块工程结构与依赖版本 |
| React + TypeScript | WebView 界面与类型化前端开发 | 工程配置及依赖版本 |
| React Flow（`@xyflow/react`） | 节点画布、视口、选择与连线交互 | 自定义媒体节点及实际负载验证 |
| SQLite（`github.com/egoist/mygo/plugins/sqlite`） | 应用级单一数据库，Go 后端通过 MyGo 官方预编译原生 SQLite 模块执行参数化查询与原子事务 | 迁移和各业务模块表结构 |
| OpenTelemetry / OTLP | 统一可观测性规范及遥测数据导出协议，应用约定见 [诊断与性能验证](architecture.md#诊断与性能验证) | SDK、采集与存储工具、数据保存位置及导出配置 |

以上为已确定但尚待工程集成的选择，实际版本和兼容约束随工程配置落实

## 待选技术

视频编辑引擎及搜索索引实现等，随对应设计和实现确定

当前阶段的模型服务接入事项见 [Demo 待确认事项](demo.md#待确认事项)

## 选型依据

界面、画布及数据库的选择承接外部 `Kurobako` 交接材料中的 `05_技术决策与验证记录.md`；桌面与后端运行框架改用 [MyGo](https://github.com/egoist/mygo)，以单一 Go 二进制承载业务模块、任务调度、SQLite 访问、桌面生命周期与 CLI，并由系统 WebView 承载 React / React Flow 界面；OpenTelemetry / OTLP 承接已确认的可观测性设计。重要技术决策的背景、候选方案和取舍按项目 ADR 机制记录
