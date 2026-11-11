# project

`project` 管理本地项目记录与画布视口，表结构由本模块维护，数据库连接、迁移和写事务由 [`internal/platform`](../platform/README.md) 提供

## 公开操作

| 操作 | 行为 |
| --- | --- |
| `CreateProject(ctx, name)` | 创建项目并返回默认视口 `{x: 0, y: 0, zoom: 1}` |
| `RenameProject(ctx, id, name)` | 更新项目名称并返回当前记录 |
| `ListProjects(ctx)` | 按最近更新时间倒序返回项目 |
| `GetProject(ctx, id)` | 读取单个项目 |
| `UpdateViewport(ctx, id, Viewport)` | 保存画布平移与缩放 |

名称去除首尾空白后不能为空。视口坐标必须有限，`zoom` 必须大于 0

每次成功写入后发布 `platform.ProjectResource` 变化，`Kind` 分别为 `created`、`renamed` 和 `viewport-updated`。失败写入不发布变化

## 装配

先执行 `Migrations()`，再通过 `New(store, changes)` 构造服务。MyGo 入口以 `Projects` 名称绑定服务：

```go
mygo.BindAs("Projects", project.New(store, changes))
```

## 持久化与退出

项目记录和视口在 SQLite 事务提交后才返回成功。关闭数据库后重新打开同一路径可以恢复记录和视口

应用退出协调器停止写入后，创建、重命名和视口更新返回 `platform.ErrWritesStopped`

## 验证

```sh
go test ./internal/project
```

集成测试使用真实临时 SQLite 数据库，覆盖创建、重命名、列表、视口更新、关闭重开以及退出拒绝写入
