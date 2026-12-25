// Package app 负责无头跨平台业务服务装配、数据库迁移组合、跨模块回调适配与本地媒体上传 HTTP 处理
//
// 核心不变量：
//   - 装配层不依赖桌面 GUI、本地化目录包或具体供应商实现包；模型与协议注册经 Options.RegisterRegistry 由根包注入并在加载 providers.json 前冻结 Registry
//   - 跨模块回调（素材 Usage Checker、项目删除/复制计划、生成成果接入、本地转码落盘适配、文本覆写撤销协调）在 Assemble 内集中注入以维持领域包单向无环依赖
//   - Services.Close 按停写、事件总线、批量导出、本地转码队列、任务引擎、回环媒体服务与 SQLite 存储顺序幂等释放资源
//
// 公开入口集中在 Assemble、Migrations、Options 与 Services
package app
