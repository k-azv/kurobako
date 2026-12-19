package platform

import "github.com/egoist/mygo/plugins/sqlite"

// TouchProjectStatement 在调用方内容写事务内显式推进项目最近编辑时间；同一事务对同一项目至多追加一次
func TouchProjectStatement(projectID string, now int64) sqlite.Statement {
	return sqlite.Statement{SQL: "UPDATE projects SET updated_at=? WHERE id=?", Args: []any{now, projectID}}
}
