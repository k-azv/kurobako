// Package project 管理项目元数据、视口状态、画布节点布局（canvas_nodes）以及项目级删除编排
//
// 核心不变量：
//   - 画布节点与 nodes 表记录一一对应且同属同一项目，视口缩放恒为正有限数、画布坐标恒为有限数
//   - 项目存在非终态生成任务时禁止删除；删除须在单事务内清理画布、节点、素材与历史后再回收孤儿 Blob
//
// 公开业务入口集中在 Service（项目 CRUD、视口更新、画布读取与节点创建/定位/选区删除/快照恢复），
// 数据库迁移由 Migrations 与 CanvasMigrations 提供
package project
