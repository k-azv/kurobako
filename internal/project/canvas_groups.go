package project

import (
	"context"
	"fmt"
	"slices"
	"strconv"
	"strings"
	"time"

	"github.com/egoist/mygo/plugins/sqlite"
	"github.com/k-azv/kurobako/internal/platform"
)

const (
	CanvasGroupColorNeutral = "neutral"
	CanvasGroupColorSlate   = "slate"
	CanvasGroupColorAmber   = "amber"
	CanvasGroupColorSage    = "sage"
	CanvasGroupColorRose    = "rose"
	CanvasGroupColorViolet  = "violet"

	defaultCanvasGroupNamePrefix = "Group"
)

var (
	ErrCanvasGroupNotFound      = platform.NewAppError("canvas_group_not_found", nil)
	ErrInvalidCanvasGroupColor  = platform.NewAppError("invalid_canvas_group_color", nil)
	ErrCanvasNodeAlreadyGrouped = platform.NewAppError("canvas_node_already_grouped", nil)
	ErrCanvasGroupCannotBeEmpty = platform.NewAppError("canvas_group_cannot_be_empty", nil)
	ErrNodeNotInGroup           = platform.NewAppError("node_not_in_group", nil)
)

var validCanvasGroupColors = map[string]bool{
	CanvasGroupColorNeutral: true,
	CanvasGroupColorSlate:   true,
	CanvasGroupColorAmber:   true,
	CanvasGroupColorSage:    true,
	CanvasGroupColorRose:    true,
	CanvasGroupColorViolet:  true,
}

func IsValidCanvasGroupColor(color string) bool {
	return validCanvasGroupColors[color]
}

type CanvasGroup struct {
	ID         string `json:"id"`
	ProjectID  string `json:"project_id"`
	Name       string `json:"name"`
	NameIsAuto bool   `json:"name_is_auto"`
	Color      string `json:"color"`
	ZIndex     int    `json:"z_index"`
	CreatedAt  int64  `json:"created_at"`
	UpdatedAt  int64  `json:"updated_at"`
}

type CreateCanvasGroupResult struct {
	Group          CanvasGroup       `json:"group"`
	Changed        bool              `json:"changed"`
	MemberNodeIDs  []string          `json:"member_node_ids"`
	PreviousGroups map[string]string `json:"previous_groups,omitempty"`
	AffectedGroups []CanvasGroup     `json:"affected_groups,omitempty"`
}

type UngroupCanvasGroupResult struct {
	Group         CanvasGroup `json:"group"`
	MemberNodeIDs []string    `json:"member_node_ids"`
	Changed       bool        `json:"changed"`
}

type UpdateCanvasGroupRequest struct {
	ProjectID     string   `json:"project_id,omitempty"`
	GroupID       string   `json:"group_id"`
	HasName       bool     `json:"has_name,omitempty"`
	Name          string   `json:"name,omitempty"`
	HasColor      bool     `json:"has_color,omitempty"`
	Color         string   `json:"color,omitempty"`
	AddNodeIDs    []string `json:"add_node_ids,omitempty"`
	RemoveNodeIDs []string `json:"remove_node_ids,omitempty"`
}

type UpdateCanvasGroupResult struct {
	Group         CanvasGroup `json:"group"`
	MemberNodeIDs []string    `json:"member_node_ids"`
	Changed       bool        `json:"changed"`
}

type CanvasGroupMemberChange struct {
	NodeID  string  `json:"node_id"`
	GroupID string  `json:"group_id"`
	HasPos  bool    `json:"has_pos,omitempty"`
	X       float64 `json:"x,omitempty"`
	Y       float64 `json:"y,omitempty"`
	ZIndex  int     `json:"z_index,omitempty"`
}

type ApplyCanvasGroupMembershipRequest struct {
	EnsureGroups       []CanvasGroup             `json:"ensure_groups,omitempty"`
	Changes            []CanvasGroupMemberChange `json:"changes"`
	OnlyIfCurrentGroup map[string]string         `json:"only_if_current_group,omitempty"`
	PruneGroupIDs      []string                  `json:"prune_group_ids,omitempty"`
}

type ApplyCanvasGroupMembershipResult struct {
	Changed         bool                      `json:"changed"`
	AppliedChanges  []CanvasGroupMemberChange `json:"applied_changes"`
	PreviousChanges []CanvasGroupMemberChange `json:"previous_changes"`
	AffectedGroups  []CanvasGroup             `json:"affected_groups"`
	CreatedGroupIDs []string                  `json:"created_group_ids"`
	DeletedGroupIDs []string                  `json:"deleted_group_ids"`
	TargetGroupID   string                    `json:"target_group_id,omitempty"`
}

const canvasGroupSelectColumns = "id,project_id,name,name_is_auto,color,z_index,created_at,updated_at"

func canvasGroupFromRow(row []any) (CanvasGroup, error) {
	if len(row) != 8 {
		return CanvasGroup{}, fmt.Errorf("project: expected 8 canvas group columns, got %d", len(row))
	}
	id, err := rowString(row[0])
	if err != nil {
		return CanvasGroup{}, err
	}
	projectID, err := rowString(row[1])
	if err != nil {
		return CanvasGroup{}, err
	}
	name, err := rowString(row[2])
	if err != nil {
		return CanvasGroup{}, err
	}
	nameIsAuto, err := rowBool(row[3])
	if err != nil {
		return CanvasGroup{}, err
	}
	color, err := rowString(row[4])
	if err != nil {
		return CanvasGroup{}, err
	}
	zIndex, err := canvasZIndex(row[5])
	if err != nil {
		return CanvasGroup{}, err
	}
	createdAt, err := rowInt64(row[6])
	if err != nil {
		return CanvasGroup{}, err
	}
	updatedAt, err := rowInt64(row[7])
	if err != nil {
		return CanvasGroup{}, err
	}
	return CanvasGroup{
		ID:         id,
		ProjectID:  projectID,
		Name:       name,
		NameIsAuto: nameIsAuto,
		Color:      color,
		ZIndex:     zIndex,
		CreatedAt:  createdAt,
		UpdatedAt:  updatedAt,
	}, nil
}

func insertCanvasGroupStatement(group CanvasGroup) sqlite.Statement {
	return sqlite.Statement{
		SQL: `INSERT INTO canvas_groups(id,project_id,name,name_is_auto,color,z_index,created_at,updated_at)
			VALUES(?,?,?,?,?,?,?,?)`,
		Args: []any{
			group.ID,
			group.ProjectID,
			group.Name,
			group.NameIsAuto,
			group.Color,
			group.ZIndex,
			group.CreatedAt,
			group.UpdatedAt,
		},
	}
}

func deleteEmptyGroupsStatements(projectID string, groupIDs []string) []sqlite.Statement {
	unique := uniqueCanvasIDs(groupIDs)
	statements := make([]sqlite.Statement, 0, len(unique))
	for _, groupID := range unique {
		statements = append(statements, sqlite.Statement{
			SQL: `DELETE FROM canvas_groups
				WHERE project_id=? AND id=?
				AND NOT EXISTS (SELECT 1 FROM canvas_nodes WHERE project_id=? AND group_id=?)`,
			Args: []any{projectID, groupID, projectID, groupID},
		})
	}
	return statements
}

func (service *Service) loadCanvasGroupLocked(ctx context.Context, projectID, groupID string) (CanvasGroup, error) {
	rows, err := service.store.Query(ctx,
		`SELECT `+canvasGroupSelectColumns+` FROM canvas_groups WHERE project_id=? AND id=?`,
		projectID, groupID,
	)
	if err != nil {
		return CanvasGroup{}, err
	}
	if len(rows.Values) == 0 {
		return CanvasGroup{}, ErrCanvasGroupNotFound
	}
	return canvasGroupFromRow(rows.Values[0])
}

func (service *Service) loadCanvasGroupsByIDLocked(ctx context.Context, projectID string, groupIDs []string) ([]CanvasGroup, error) {
	unique := uniqueCanvasIDs(groupIDs)
	if len(unique) == 0 {
		return []CanvasGroup{}, nil
	}
	groups := make([]CanvasGroup, 0, len(unique))
	err := platform.EachIDBatch(unique, func(batch []string) error {
		args := make([]any, 0, len(batch)+1)
		args = append(args, projectID)
		for _, id := range batch {
			args = append(args, id)
		}
		rows, queryErr := service.store.Query(ctx,
			`SELECT `+canvasGroupSelectColumns+` FROM canvas_groups
				WHERE project_id=? AND id IN (`+platform.SQLPlaceholders(len(batch))+`)
				ORDER BY z_index ASC, rowid ASC`,
			args...,
		)
		if queryErr != nil {
			return queryErr
		}
		for _, row := range rows.Values {
			group, parseErr := canvasGroupFromRow(row)
			if parseErr != nil {
				return parseErr
			}
			groups = append(groups, group)
		}
		return nil
	})
	if err != nil {
		return nil, err
	}
	return groups, nil
}

func (service *Service) nextCanvasGroupZIndex(ctx context.Context, projectID string) (int, error) {
	rows, err := service.store.Query(ctx, "SELECT COALESCE(MAX(z_index), 0) + 1 FROM canvas_groups WHERE project_id=?", projectID)
	if err != nil {
		return 0, err
	}
	if len(rows.Values) != 1 || len(rows.Values[0]) != 1 {
		return 0, fmt.Errorf("project: expected one next canvas group z_index row")
	}
	return canvasZIndex(rows.Values[0][0])
}

func (service *Service) loadCanvasGroupNamesLocked(ctx context.Context, projectID, excludeGroupID string) (map[string]bool, error) {
	var (
		sql  string
		args []any
	)
	if excludeGroupID != "" {
		sql = "SELECT name FROM canvas_groups WHERE project_id=? AND id<>?"
		args = []any{projectID, excludeGroupID}
	} else {
		sql = "SELECT name FROM canvas_groups WHERE project_id=?"
		args = []any{projectID}
	}
	rows, err := service.store.Query(ctx, sql, args...)
	if err != nil {
		return nil, err
	}
	existing := make(map[string]bool, len(rows.Values))
	for _, row := range rows.Values {
		name, parseErr := rowString(row[0])
		if parseErr != nil {
			return nil, parseErr
		}
		existing[name] = true
	}
	return existing, nil
}

func (service *Service) allocateCanvasGroupNameLocked(ctx context.Context, projectID, defaultPrefix, excludeGroupID string) (string, error) {
	prefix := strings.TrimSpace(defaultPrefix)
	if prefix == "" {
		prefix = defaultCanvasGroupNamePrefix
	}
	existing, err := service.loadCanvasGroupNamesLocked(ctx, projectID, excludeGroupID)
	if err != nil {
		return "", err
	}
	for index := 1; ; index++ {
		candidate := prefix + " " + strconv.Itoa(index)
		if !existing[candidate] {
			return candidate, nil
		}
	}
}

func (service *Service) loadCanvasNodeGroupsLocked(ctx context.Context, projectID string, nodeIDs []string) (map[string]string, error) {
	groups := make(map[string]string, len(nodeIDs))
	err := platform.EachIDBatch(uniqueCanvasIDs(nodeIDs), func(batch []string) error {
		args := make([]any, 0, len(batch)+1)
		args = append(args, projectID)
		for _, id := range batch {
			args = append(args, id)
		}
		rows, queryErr := service.store.Query(ctx,
			`SELECT node_id, COALESCE(group_id, '') FROM canvas_nodes
				WHERE project_id=? AND node_id IN (`+platform.SQLPlaceholders(len(batch))+`)`,
			args...,
		)
		if queryErr != nil {
			return queryErr
		}
		for _, row := range rows.Values {
			nodeID, nErr := rowString(row[0])
			if nErr != nil {
				return nErr
			}
			groupID, gErr := rowString(row[1])
			if gErr != nil {
				return gErr
			}
			groups[nodeID] = groupID
		}
		return nil
	})
	if err != nil {
		return nil, err
	}
	return groups, nil
}

func (service *Service) CreateCanvasGroup(ctx context.Context, projectID string, nodeIDs []string, defaultNamePrefix string) (CreateCanvasGroupResult, error) {
	return service.createCanvasGroup(ctx, projectID, nodeIDs, "", "", defaultNamePrefix)
}

func (service *Service) CreateCanvasGroupWithOptions(ctx context.Context, projectID string, nodeIDs []string, name, color, defaultNamePrefix string) (CreateCanvasGroupResult, error) {
	return service.createCanvasGroup(ctx, projectID, nodeIDs, name, color, defaultNamePrefix)
}

func (service *Service) createCanvasGroup(ctx context.Context, projectID string, nodeIDs []string, explicitName, explicitColor, defaultNamePrefix string) (result CreateCanvasGroupResult, err error) {
	uniqueIDs := uniqueCanvasIDs(nodeIDs)
	if len(uniqueIDs) == 0 {
		return CreateCanvasGroupResult{}, platform.NewAppError("node_not_on_canvas", nil)
	}
	trimmedName := strings.TrimSpace(explicitName)
	color := strings.TrimSpace(explicitColor)
	if color == "" {
		color = CanvasGroupColorNeutral
	} else if !IsValidCanvasGroupColor(color) {
		return CreateCanvasGroupResult{}, ErrInvalidCanvasGroupColor
	}
	err = service.store.WithWrite(ctx, func(ctx context.Context) error {
		if _, opErr := service.getProjectRow(ctx, projectID); opErr != nil {
			return opErr
		}
		previousByNode, opErr := service.loadCanvasNodeGroupsLocked(ctx, projectID, uniqueIDs)
		if opErr != nil {
			return opErr
		}
		if len(previousByNode) != len(uniqueIDs) {
			return platform.NewAppError("node_not_on_canvas", nil)
		}

		// 若所选节点恰好完整构成同一既有编组且未显式覆盖名称/颜色，幂等无操作不写库不发事件
		sharedOldGroup := previousByNode[uniqueIDs[0]]
		allSameOldGroup := sharedOldGroup != "" && trimmedName == "" && explicitColor == ""
		oldGroupIDs := make([]string, 0, len(uniqueIDs))
		for _, id := range uniqueIDs {
			oldGroupID := previousByNode[id]
			if oldGroupID != sharedOldGroup {
				allSameOldGroup = false
			}
			if oldGroupID != "" {
				oldGroupIDs = append(oldGroupIDs, oldGroupID)
			}
		}
		if allSameOldGroup {
			countRows, countErr := service.store.Query(ctx,
				"SELECT COUNT(*) FROM canvas_nodes WHERE project_id=? AND group_id=?",
				projectID, sharedOldGroup,
			)
			if countErr != nil {
				return countErr
			}
			totalMembers, parseErr := rowInt(countRows.Values[0][0])
			if parseErr != nil {
				return parseErr
			}
			if totalMembers == len(uniqueIDs) {
				existing, loadErr := service.loadCanvasGroupLocked(ctx, projectID, sharedOldGroup)
				if loadErr != nil {
					return loadErr
				}
				result = CreateCanvasGroupResult{
					Group:         existing,
					Changed:       false,
					MemberNodeIDs: uniqueIDs,
				}
				return nil
			}
		}

		affectedGroups, opErr := service.loadCanvasGroupsByIDLocked(ctx, projectID, oldGroupIDs)
		if opErr != nil {
			return opErr
		}
		groupID, opErr := newID()
		if opErr != nil {
			return opErr
		}
		name := trimmedName
		nameIsAuto := false
		if name == "" {
			name, opErr = service.allocateCanvasGroupNameLocked(ctx, projectID, defaultNamePrefix, "")
			if opErr != nil {
				return opErr
			}
			nameIsAuto = true
		}
		zIndex, opErr := service.nextCanvasGroupZIndex(ctx, projectID)
		if opErr != nil {
			return opErr
		}
		now := time.Now().UnixMilli()
		created := CanvasGroup{
			ID:         groupID,
			ProjectID:  projectID,
			Name:       name,
			NameIsAuto: nameIsAuto,
			Color:      color,
			ZIndex:     zIndex,
			CreatedAt:  now,
			UpdatedAt:  now,
		}
		statements := make([]sqlite.Statement, 0, 1+len(uniqueIDs)+len(oldGroupIDs)+1)
		statements = append(statements, insertCanvasGroupStatement(created))
		for _, id := range uniqueIDs {
			statements = append(statements, sqlite.Statement{
				SQL:  "UPDATE canvas_nodes SET group_id=? WHERE project_id=? AND node_id=?",
				Args: []any{created.ID, projectID, id},
			})
		}
		statements = append(statements, deleteEmptyGroupsStatements(projectID, oldGroupIDs)...)
		statements = append(statements, platform.TouchProjectStatement(projectID, now))
		if _, opErr = service.store.Transaction(ctx, statements); opErr != nil {
			return opErr
		}
		result = CreateCanvasGroupResult{
			Group:          created,
			Changed:        true,
			MemberNodeIDs:  uniqueIDs,
			PreviousGroups: previousByNode,
			AffectedGroups: affectedGroups,
		}
		return nil
	})
	if err != nil {
		return CreateCanvasGroupResult{}, err
	}
	if result.Changed {
		service.publishCanvas(projectID)
	}
	return result, nil
}

func (service *Service) ResolveCanvasGroupProjectID(ctx context.Context, groupID string) (string, error) {
	if strings.TrimSpace(groupID) == "" {
		return "", ErrCanvasGroupNotFound
	}
	var projectID string
	err := service.store.WithRead(ctx, func(ctx context.Context) error {
		rows, queryErr := service.store.Query(ctx, "SELECT project_id FROM canvas_groups WHERE id=?", groupID)
		if queryErr != nil {
			return queryErr
		}
		if len(rows.Values) == 0 {
			return ErrCanvasGroupNotFound
		}
		value, parseErr := rowString(rows.Values[0][0])
		if parseErr != nil {
			return parseErr
		}
		projectID = value
		return nil
	})
	return projectID, err
}

// UpdateCanvasGroup 在单写锁单事务内原子提交编组改名、改色与增删成员；任一校验失败整事务回滚且不发事件
func (service *Service) UpdateCanvasGroup(ctx context.Context, req UpdateCanvasGroupRequest) (result UpdateCanvasGroupResult, err error) {
	groupID := strings.TrimSpace(req.GroupID)
	if groupID == "" {
		return UpdateCanvasGroupResult{}, ErrCanvasGroupNotFound
	}
	if req.HasColor && !IsValidCanvasGroupColor(req.Color) {
		return UpdateCanvasGroupResult{}, ErrInvalidCanvasGroupColor
	}
	nextName := strings.TrimSpace(req.Name)
	if req.HasName && nextName == "" {
		return UpdateCanvasGroupResult{}, ErrInvalidName
	}
	addIDs := uniqueCanvasIDs(req.AddNodeIDs)
	removeIDs := uniqueCanvasIDs(req.RemoveNodeIDs)
	removeSet := make(map[string]bool, len(removeIDs))
	for _, id := range removeIDs {
		removeSet[id] = true
	}
	for _, id := range addIDs {
		if removeSet[id] {
			return UpdateCanvasGroupResult{}, platform.NewAppError("invalid_args", map[string]string{"node_id": id})
		}
	}

	var projectID string
	err = service.store.WithWrite(ctx, func(ctx context.Context) error {
		var (
			group CanvasGroup
			opErr error
		)
		if strings.TrimSpace(req.ProjectID) != "" {
			projectID = strings.TrimSpace(req.ProjectID)
			group, opErr = service.loadCanvasGroupLocked(ctx, projectID, groupID)
		} else {
			rows, queryErr := service.store.Query(ctx,
				`SELECT `+canvasGroupSelectColumns+` FROM canvas_groups WHERE id=?`,
				groupID,
			)
			if queryErr != nil {
				return queryErr
			}
			if len(rows.Values) == 0 {
				return ErrCanvasGroupNotFound
			}
			group, opErr = canvasGroupFromRow(rows.Values[0])
			projectID = group.ProjectID
		}
		if opErr != nil {
			return opErr
		}

		currentRows, opErr := service.store.Query(ctx,
			`SELECT node_id FROM canvas_nodes WHERE project_id=? AND group_id=? ORDER BY z_index ASC, rowid ASC`,
			projectID, groupID,
		)
		if opErr != nil {
			return opErr
		}
		currentMembers := make([]string, 0, len(currentRows.Values))
		for _, row := range currentRows.Values {
			memberID, parseErr := rowString(row[0])
			if parseErr != nil {
				return parseErr
			}
			currentMembers = append(currentMembers, memberID)
		}

		affectedIDs := append(slices.Clone(addIDs), removeIDs...)
		states, opErr := service.loadCanvasNodeStatesLocked(ctx, projectID, affectedIDs)
		if opErr != nil {
			return opErr
		}
		toAdd := make([]string, 0, len(addIDs))
		for _, id := range addIDs {
			state, exists := states[id]
			if !exists {
				return platform.NewAppError("node_not_on_canvas", map[string]string{"node_id": id})
			}
			if state.groupID == groupID {
				continue
			}
			if state.groupID != "" {
				return ErrCanvasNodeAlreadyGrouped
			}
			toAdd = append(toAdd, id)
		}
		toRemove := make([]string, 0, len(removeIDs))
		for _, id := range removeIDs {
			state, exists := states[id]
			if !exists {
				return platform.NewAppError("node_not_on_canvas", map[string]string{"node_id": id})
			}
			if state.groupID != groupID {
				return ErrNodeNotInGroup
			}
			toRemove = append(toRemove, id)
		}

		finalMembers := make([]string, 0, len(currentMembers)-len(toRemove)+len(toAdd))
		for _, id := range currentMembers {
			if !removeSet[id] {
				finalMembers = append(finalMembers, id)
			}
		}
		finalMembers = append(finalMembers, toAdd...)
		if len(finalMembers) == 0 {
			return ErrCanvasGroupCannotBeEmpty
		}

		nameChanged := req.HasName && (group.Name != nextName || group.NameIsAuto)
		colorChanged := req.HasColor && group.Color != req.Color
		metaChanged := nameChanged || colorChanged
		if !metaChanged && len(toAdd) == 0 && len(toRemove) == 0 {
			result = UpdateCanvasGroupResult{
				Group:         group,
				MemberNodeIDs: finalMembers,
				Changed:       false,
			}
			return nil
		}

		now := time.Now().UnixMilli()
		after := group
		if nameChanged {
			after.Name = nextName
			after.NameIsAuto = false
		}
		if colorChanged {
			after.Color = req.Color
		}
		after.UpdatedAt = now

		statements := make([]sqlite.Statement, 0, 1+len(toAdd)+len(toRemove)+1)
		if metaChanged {
			statements = append(statements, sqlite.Statement{
				SQL:  "UPDATE canvas_groups SET name=?, name_is_auto=?, color=?, updated_at=? WHERE project_id=? AND id=?",
				Args: []any{after.Name, after.NameIsAuto, after.Color, now, projectID, groupID},
			})
		} else {
			statements = append(statements, sqlite.Statement{
				SQL:  "UPDATE canvas_groups SET updated_at=? WHERE project_id=? AND id=?",
				Args: []any{now, projectID, groupID},
			})
		}
		for _, id := range toAdd {
			statements = append(statements, sqlite.Statement{
				SQL:  "UPDATE canvas_nodes SET group_id=? WHERE project_id=? AND node_id=?",
				Args: []any{groupID, projectID, id},
			})
		}
		for _, id := range toRemove {
			statements = append(statements, sqlite.Statement{
				SQL:  "UPDATE canvas_nodes SET group_id=NULL WHERE project_id=? AND node_id=?",
				Args: []any{projectID, id},
			})
		}
		statements = append(statements, platform.TouchProjectStatement(projectID, now))
		if _, opErr = service.store.Transaction(ctx, statements); opErr != nil {
			return opErr
		}
		result = UpdateCanvasGroupResult{
			Group:         after,
			MemberNodeIDs: finalMembers,
			Changed:       true,
		}
		return nil
	})
	if err != nil {
		return UpdateCanvasGroupResult{}, err
	}
	if result.Changed {
		service.publishCanvas(projectID)
	}
	return result, nil
}

func (service *Service) UngroupCanvasGroup(ctx context.Context, projectID, groupID string) (result UngroupCanvasGroupResult, err error) {
	if groupID == "" {
		return UngroupCanvasGroupResult{}, ErrCanvasGroupNotFound
	}
	err = service.store.WithWrite(ctx, func(ctx context.Context) error {
		group, opErr := service.loadCanvasGroupLocked(ctx, projectID, groupID)
		if opErr != nil {
			return opErr
		}
		rows, opErr := service.store.Query(ctx,
			`SELECT node_id FROM canvas_nodes WHERE project_id=? AND group_id=? ORDER BY z_index ASC, rowid ASC`,
			projectID, groupID,
		)
		if opErr != nil {
			return opErr
		}
		memberIDs := make([]string, 0, len(rows.Values))
		for _, row := range rows.Values {
			memberID, parseErr := rowString(row[0])
			if parseErr != nil {
				return parseErr
			}
			memberIDs = append(memberIDs, memberID)
		}
		now := time.Now().UnixMilli()
		statements := []sqlite.Statement{
			{
				SQL:  "UPDATE canvas_nodes SET group_id=NULL WHERE project_id=? AND group_id=?",
				Args: []any{projectID, groupID},
			},
			{
				SQL:  "DELETE FROM canvas_groups WHERE project_id=? AND id=?",
				Args: []any{projectID, groupID},
			},
			platform.TouchProjectStatement(projectID, now),
		}
		if _, opErr = service.store.Transaction(ctx, statements); opErr != nil {
			return opErr
		}
		result = UngroupCanvasGroupResult{
			Group:         group,
			MemberNodeIDs: memberIDs,
			Changed:       true,
		}
		return nil
	})
	if err != nil {
		return UngroupCanvasGroupResult{}, err
	}
	if result.Changed {
		service.publishCanvas(projectID)
	}
	return result, nil
}

func (service *Service) RenameCanvasGroup(ctx context.Context, projectID, groupID, name, defaultNamePrefix string) (CanvasGroup, error) {
	after, _, _, err := service.RenameCanvasGroupCaptured(ctx, projectID, groupID, name, defaultNamePrefix)
	return after, err
}

func (service *Service) RenameCanvasGroupCaptured(ctx context.Context, projectID, groupID, name, defaultNamePrefix string) (after, before CanvasGroup, changed bool, err error) {
	trimmed := strings.TrimSpace(name)
	err = service.store.WithWrite(ctx, func(ctx context.Context) error {
		previous, opErr := service.loadCanvasGroupLocked(ctx, projectID, groupID)
		if opErr != nil {
			return opErr
		}
		nextName := trimmed
		nextAuto := false
		if nextName == "" {
			nextName, opErr = service.allocateCanvasGroupNameLocked(ctx, projectID, defaultNamePrefix, groupID)
			if opErr != nil {
				return opErr
			}
			nextAuto = true
		}
		if previous.Name == nextName && previous.NameIsAuto == nextAuto {
			before = previous
			after = previous
			return nil
		}
		now := time.Now().UnixMilli()
		if _, opErr = service.store.Transaction(ctx, []sqlite.Statement{
			{
				SQL:  "UPDATE canvas_groups SET name=?, name_is_auto=?, updated_at=? WHERE project_id=? AND id=?",
				Args: []any{nextName, nextAuto, now, projectID, groupID},
			},
			platform.TouchProjectStatement(projectID, now),
		}); opErr != nil {
			return opErr
		}
		before = previous
		after = previous
		after.Name = nextName
		after.NameIsAuto = nextAuto
		after.UpdatedAt = now
		changed = true
		return nil
	})
	if err != nil {
		return CanvasGroup{}, CanvasGroup{}, false, err
	}
	if changed {
		service.publishCanvas(projectID)
	}
	return after, before, changed, nil
}

func (service *Service) RestoreCanvasGroupNameCaptured(ctx context.Context, projectID, groupID, name string, nameIsAuto bool) (after, before CanvasGroup, changed bool, err error) {
	trimmed := strings.TrimSpace(name)
	if trimmed == "" {
		return CanvasGroup{}, CanvasGroup{}, false, ErrInvalidName
	}
	err = service.store.WithWrite(ctx, func(ctx context.Context) error {
		previous, opErr := service.loadCanvasGroupLocked(ctx, projectID, groupID)
		if opErr != nil {
			return opErr
		}
		if previous.Name == trimmed && previous.NameIsAuto == nameIsAuto {
			before = previous
			after = previous
			return nil
		}
		now := time.Now().UnixMilli()
		if _, opErr = service.store.Transaction(ctx, []sqlite.Statement{
			{
				SQL:  "UPDATE canvas_groups SET name=?, name_is_auto=?, updated_at=? WHERE project_id=? AND id=?",
				Args: []any{trimmed, nameIsAuto, now, projectID, groupID},
			},
			platform.TouchProjectStatement(projectID, now),
		}); opErr != nil {
			return opErr
		}
		before = previous
		after = previous
		after.Name = trimmed
		after.NameIsAuto = nameIsAuto
		after.UpdatedAt = now
		changed = true
		return nil
	})
	if err != nil {
		return CanvasGroup{}, CanvasGroup{}, false, err
	}
	if changed {
		service.publishCanvas(projectID)
	}
	return after, before, changed, nil
}

func (service *Service) UpdateCanvasGroupColor(ctx context.Context, projectID, groupID, color string) (CanvasGroup, error) {
	after, _, _, err := service.UpdateCanvasGroupColorCaptured(ctx, projectID, groupID, color)
	return after, err
}

func (service *Service) UpdateCanvasGroupColorCaptured(ctx context.Context, projectID, groupID, color string) (after, before CanvasGroup, changed bool, err error) {
	if !IsValidCanvasGroupColor(color) {
		return CanvasGroup{}, CanvasGroup{}, false, ErrInvalidCanvasGroupColor
	}
	err = service.store.WithWrite(ctx, func(ctx context.Context) error {
		previous, opErr := service.loadCanvasGroupLocked(ctx, projectID, groupID)
		if opErr != nil {
			return opErr
		}
		if previous.Color == color {
			before = previous
			after = previous
			return nil
		}
		now := time.Now().UnixMilli()
		if _, opErr = service.store.Transaction(ctx, []sqlite.Statement{
			{
				SQL:  "UPDATE canvas_groups SET color=?, updated_at=? WHERE project_id=? AND id=?",
				Args: []any{color, now, projectID, groupID},
			},
			platform.TouchProjectStatement(projectID, now),
		}); opErr != nil {
			return opErr
		}
		before = previous
		after = previous
		after.Color = color
		after.UpdatedAt = now
		changed = true
		return nil
	})
	if err != nil {
		return CanvasGroup{}, CanvasGroup{}, false, err
	}
	if changed {
		service.publishCanvas(projectID)
	}
	return after, before, changed, nil
}

func (service *Service) MoveCanvasGroup(ctx context.Context, projectID, groupID string, groupZIndex int, positions []Position) error {
	_, _, _, _, err := service.MoveCanvasGroupCaptured(ctx, projectID, groupID, groupZIndex, positions)
	return err
}

func (service *Service) MoveCanvasGroupCaptured(
	ctx context.Context,
	projectID, groupID string,
	groupZIndex int,
	positions []Position,
) (beforeGroupZ int, groupZChanged bool, beforePositions, afterPositions []Position, err error) {
	beforePositions = []Position{}
	afterPositions = []Position{}
	err = service.store.WithWrite(ctx, func(ctx context.Context) error {
		group, opErr := service.loadCanvasGroupLocked(ctx, projectID, groupID)
		if opErr != nil {
			return opErr
		}
		beforeGroupZ = group.ZIndex
		groupZChanged = group.ZIndex != groupZIndex

		targets := make([]Position, 0, len(positions))
		targetIndex := make(map[string]int, len(positions))
		for _, position := range positions {
			if posErr := validateCanvasPosition(position.X, position.Y); posErr != nil {
				return posErr
			}
			if index, exists := targetIndex[position.ID]; exists {
				targets[index] = position
				continue
			}
			targetIndex[position.ID] = len(targets)
			targets = append(targets, position)
		}

		changed := make([]Position, 0, len(targets))
		beforeByID := make(map[string]Position, len(targets))
		if len(targets) > 0 {
			ids := make([]string, len(targets))
			for index, position := range targets {
				ids[index] = position.ID
			}
			currentByID := make(map[string]Position, len(ids))
			posErr := platform.EachIDBatch(ids, func(batch []string) error {
				args := make([]any, 0, len(batch)+2)
				args = append(args, projectID, groupID)
				for _, id := range batch {
					args = append(args, id)
				}
				rows, queryErr := service.store.Query(ctx,
					`SELECT node_id,x,y,z_index FROM canvas_nodes
						WHERE project_id=? AND group_id=? AND node_id IN (`+platform.SQLPlaceholders(len(batch))+`)`,
					args...,
				)
				if queryErr != nil {
					return queryErr
				}
				for _, row := range rows.Values {
					id, nErr := rowString(row[0])
					if nErr != nil {
						return nErr
					}
					x, xErr := rowFloat64(row[1])
					if xErr != nil {
						return xErr
					}
					y, yErr := rowFloat64(row[2])
					if yErr != nil {
						return yErr
					}
					zIndex, zErr := canvasZIndex(row[3])
					if zErr != nil {
						return zErr
					}
					currentByID[id] = Position{ID: id, X: x, Y: y, ZIndex: zIndex}
				}
				return nil
			})
			if posErr != nil {
				return posErr
			}
			for _, position := range targets {
				previous, exists := currentByID[position.ID]
				if !exists || (previous.X == position.X && previous.Y == position.Y && previous.ZIndex == position.ZIndex) {
					continue
				}
				changed = append(changed, position)
				beforeByID[position.ID] = previous
			}
		}

		if !groupZChanged && len(changed) == 0 {
			return nil
		}

		now := time.Now().UnixMilli()
		statements := make([]sqlite.Statement, 0, 1+len(changed)+1)
		if groupZChanged {
			statements = append(statements, sqlite.Statement{
				SQL:  "UPDATE canvas_groups SET z_index=?, updated_at=? WHERE project_id=? AND id=?",
				Args: []any{groupZIndex, now, projectID, groupID},
			})
		}
		for _, value := range changed {
			statements = append(statements, sqlite.Statement{
				SQL:  "UPDATE canvas_nodes SET x=?,y=?,z_index=? WHERE project_id=? AND group_id=? AND node_id=?",
				Args: []any{value.X, value.Y, value.ZIndex, projectID, groupID, value.ID},
			})
		}
		statements = append(statements, platform.TouchProjectStatement(projectID, now))
		results, txErr := service.store.Transaction(ctx, statements)
		if txErr != nil {
			return txErr
		}
		offset := 0
		if groupZChanged {
			offset = 1
		}
		for index := range changed {
			if offset+index < len(results) && results[offset+index].Changes > 0 {
				beforePositions = append(beforePositions, beforeByID[changed[index].ID])
				afterPositions = append(afterPositions, changed[index])
			}
		}
		return nil
	})
	if err != nil {
		return 0, false, nil, nil, err
	}
	if groupZChanged || len(beforePositions) > 0 {
		service.publishCanvas(projectID)
	}
	return beforeGroupZ, groupZChanged, beforePositions, afterPositions, nil
}

type canvasNodeStateRow struct {
	groupID string
	x       float64
	y       float64
	zIndex  int
}

func (service *Service) loadCanvasNodeStatesLocked(ctx context.Context, projectID string, nodeIDs []string) (map[string]canvasNodeStateRow, error) {
	states := make(map[string]canvasNodeStateRow, len(nodeIDs))
	if len(nodeIDs) == 0 {
		return states, nil
	}
	err := platform.EachIDBatch(uniqueCanvasIDs(nodeIDs), func(batch []string) error {
		args := make([]any, 0, len(batch)+1)
		args = append(args, projectID)
		for _, id := range batch {
			args = append(args, id)
		}
		rows, queryErr := service.store.Query(ctx,
			`SELECT node_id, COALESCE(group_id, ''), x, y, z_index FROM canvas_nodes
				WHERE project_id=? AND node_id IN (`+platform.SQLPlaceholders(len(batch))+`)`,
			args...,
		)
		if queryErr != nil {
			return queryErr
		}
		for _, row := range rows.Values {
			id, nErr := rowString(row[0])
			if nErr != nil {
				return nErr
			}
			groupID, gErr := rowString(row[1])
			if gErr != nil {
				return gErr
			}
			x, xErr := rowFloat64(row[2])
			if xErr != nil {
				return xErr
			}
			y, yErr := rowFloat64(row[3])
			if yErr != nil {
				return yErr
			}
			zIndex, zErr := canvasZIndex(row[4])
			if zErr != nil {
				return zErr
			}
			states[id] = canvasNodeStateRow{groupID: groupID, x: x, y: y, zIndex: zIndex}
		}
		return nil
	})
	if err != nil {
		return nil, err
	}
	return states, nil
}

func emptyMembershipResult() ApplyCanvasGroupMembershipResult {
	return ApplyCanvasGroupMembershipResult{
		AppliedChanges:  []CanvasGroupMemberChange{},
		PreviousChanges: []CanvasGroupMemberChange{},
		AffectedGroups:  []CanvasGroup{},
		CreatedGroupIDs: []string{},
		DeletedGroupIDs: []string{},
	}
}

func (service *Service) AddNodesToGroup(
	ctx context.Context,
	projectID, groupID string,
	positions []Position,
) (result ApplyCanvasGroupMembershipResult, err error) {
	result = emptyMembershipResult()
	if groupID == "" {
		return result, ErrCanvasGroupNotFound
	}
	targets := make([]Position, 0, len(positions))
	targetIndex := make(map[string]int, len(positions))
	for _, position := range positions {
		if position.ID == "" {
			continue
		}
		if posErr := validateCanvasPosition(position.X, position.Y); posErr != nil {
			return result, posErr
		}
		if index, exists := targetIndex[position.ID]; exists {
			targets[index] = position
			continue
		}
		targetIndex[position.ID] = len(targets)
		targets = append(targets, position)
	}
	err = service.store.WithWrite(ctx, func(ctx context.Context) error {
		if _, opErr := service.loadCanvasGroupLocked(ctx, projectID, groupID); opErr != nil {
			return opErr
		}
		if len(targets) == 0 {
			return nil
		}
		nodeIDs := make([]string, len(targets))
		for index, position := range targets {
			nodeIDs[index] = position.ID
		}
		currentByNode, opErr := service.loadCanvasNodeStatesLocked(ctx, projectID, nodeIDs)
		if opErr != nil {
			return opErr
		}
		if len(currentByNode) != len(targets) {
			return platform.NewAppError("node_not_on_canvas", nil)
		}
		applied := make([]CanvasGroupMemberChange, 0, len(targets))
		previous := make([]CanvasGroupMemberChange, 0, len(targets))
		for _, position := range targets {
			current := currentByNode[position.ID]
			if current.groupID != "" {
				return ErrCanvasNodeAlreadyGrouped
			}
			applied = append(applied, CanvasGroupMemberChange{
				NodeID:  position.ID,
				GroupID: groupID,
				HasPos:  true,
				X:       position.X,
				Y:       position.Y,
				ZIndex:  position.ZIndex,
			})
			previous = append(previous, CanvasGroupMemberChange{
				NodeID:  position.ID,
				GroupID: "",
				HasPos:  true,
				X:       current.x,
				Y:       current.y,
				ZIndex:  current.zIndex,
			})
		}
		now := time.Now().UnixMilli()
		statements := make([]sqlite.Statement, 0, len(applied)+1)
		for _, change := range applied {
			statements = append(statements, sqlite.Statement{
				SQL:  "UPDATE canvas_nodes SET group_id=?, x=?, y=?, z_index=? WHERE project_id=? AND node_id=?",
				Args: []any{groupID, change.X, change.Y, change.ZIndex, projectID, change.NodeID},
			})
		}
		statements = append(statements, platform.TouchProjectStatement(projectID, now))
		if _, opErr = service.store.Transaction(ctx, statements); opErr != nil {
			return opErr
		}
		result = ApplyCanvasGroupMembershipResult{
			Changed:         true,
			AppliedChanges:  applied,
			PreviousChanges: previous,
			AffectedGroups:  []CanvasGroup{},
			CreatedGroupIDs: []string{},
			DeletedGroupIDs: []string{},
			TargetGroupID:   groupID,
		}
		return nil
	})
	if err != nil {
		return emptyMembershipResult(), err
	}
	if result.Changed {
		service.publishCanvas(projectID)
	}
	return result, nil
}

func (service *Service) RemoveNodesFromGroup(
	ctx context.Context,
	projectID string,
	nodeIDs []string,
) (ApplyCanvasGroupMembershipResult, error) {
	uniqueIDs := uniqueCanvasIDs(nodeIDs)
	if len(uniqueIDs) == 0 {
		return emptyMembershipResult(), nil
	}
	changes := make([]CanvasGroupMemberChange, len(uniqueIDs))
	for index, nodeID := range uniqueIDs {
		changes[index] = CanvasGroupMemberChange{NodeID: nodeID, GroupID: ""}
	}
	return service.ApplyCanvasGroupMembership(ctx, projectID, ApplyCanvasGroupMembershipRequest{
		Changes: changes,
	})
}

// ApplyCanvasGroupMembership 为归属变更类命令（create_group、ungroup、update_group_members）提供单事务回放，并冻结全部受影响旧组元数据
func (service *Service) ApplyCanvasGroupMembership(
	ctx context.Context,
	projectID string,
	req ApplyCanvasGroupMembershipRequest,
) (result ApplyCanvasGroupMembershipResult, err error) {
	result = emptyMembershipResult()
	err = service.store.WithWrite(ctx, func(ctx context.Context) error {
		deduped := make([]CanvasGroupMemberChange, 0, len(req.Changes))
		dedupedIndex := make(map[string]int, len(req.Changes))
		for _, change := range req.Changes {
			if change.NodeID == "" {
				continue
			}
			if change.HasPos {
				if posErr := validateCanvasPosition(change.X, change.Y); posErr != nil {
					return posErr
				}
			}
			if index, exists := dedupedIndex[change.NodeID]; exists {
				deduped[index] = change
				continue
			}
			dedupedIndex[change.NodeID] = len(deduped)
			deduped = append(deduped, change)
		}
		if len(deduped) == 0 && len(req.PruneGroupIDs) == 0 {
			return nil
		}

		ensureByID := make(map[string]CanvasGroup, len(req.EnsureGroups))
		for _, group := range req.EnsureGroups {
			if group.ID == "" {
				continue
			}
			if !IsValidCanvasGroupColor(group.Color) {
				return ErrInvalidCanvasGroupColor
			}
			group.ProjectID = projectID
			ensureByID[group.ID] = group
		}

		nodeIDs := make([]string, len(deduped))
		for index, change := range deduped {
			nodeIDs[index] = change.NodeID
		}
		currentByNode, qErr := service.loadCanvasNodeStatesLocked(ctx, projectID, nodeIDs)
		if qErr != nil {
			return qErr
		}

		targetGroupIDs := make([]string, 0, len(deduped))
		for _, change := range deduped {
			if change.GroupID != "" {
				targetGroupIDs = append(targetGroupIDs, change.GroupID)
			}
		}
		existingTargets, opErr := service.loadCanvasGroupsByIDLocked(ctx, projectID, targetGroupIDs)
		if opErr != nil {
			return opErr
		}
		existingGroupSet := make(map[string]bool, len(existingTargets))
		for _, group := range existingTargets {
			existingGroupSet[group.ID] = true
		}

		applied := make([]CanvasGroupMemberChange, 0, len(deduped))
		previous := make([]CanvasGroupMemberChange, 0, len(deduped))
		affectedOldGroupIDs := make([]string, 0, len(deduped))
		groupsToCreate := make([]CanvasGroup, 0)
		queuedCreate := map[string]bool{}

		for _, change := range deduped {
			current, exists := currentByNode[change.NodeID]
			if !exists {
				continue
			}
			if expected, guarded := req.OnlyIfCurrentGroup[change.NodeID]; guarded && current.groupID != expected {
				continue
			}
			posChanged := change.HasPos && (current.x != change.X || current.y != change.Y || current.zIndex != change.ZIndex)
			if current.groupID == change.GroupID && !posChanged {
				continue
			}
			if change.GroupID != "" && !existingGroupSet[change.GroupID] {
				meta, hasMeta := ensureByID[change.GroupID]
				if !hasMeta {
					return ErrCanvasGroupNotFound
				}
				if !queuedCreate[change.GroupID] {
					queuedCreate[change.GroupID] = true
					groupsToCreate = append(groupsToCreate, meta)
				}
			}
			if current.groupID != "" {
				affectedOldGroupIDs = append(affectedOldGroupIDs, current.groupID)
			}
			applied = append(applied, change)
			prev := CanvasGroupMemberChange{
				NodeID:  change.NodeID,
				GroupID: current.groupID,
			}
			if change.HasPos {
				prev.HasPos = true
				prev.X = current.x
				prev.Y = current.y
				prev.ZIndex = current.zIndex
			}
			previous = append(previous, prev)
		}

		pruneIDs := uniqueCanvasIDs(append(slices.Clone(affectedOldGroupIDs), req.PruneGroupIDs...))
		if len(applied) == 0 && len(pruneIDs) == 0 {
			return nil
		}

		affectedGroups, opErr := service.loadCanvasGroupsByIDLocked(ctx, projectID, pruneIDs)
		if opErr != nil {
			return opErr
		}
		if len(applied) == 0 && len(affectedGroups) == 0 {
			return nil
		}

		now := time.Now().UnixMilli()
		statements := make([]sqlite.Statement, 0, len(groupsToCreate)+len(applied)+len(pruneIDs)+1)
		for _, group := range groupsToCreate {
			if group.CreatedAt == 0 {
				group.CreatedAt = now
			}
			if group.UpdatedAt == 0 {
				group.UpdatedAt = now
			}
			statements = append(statements, insertCanvasGroupStatement(group))
		}
		for _, change := range applied {
			if change.HasPos {
				statements = append(statements, sqlite.Statement{
					SQL:  "UPDATE canvas_nodes SET group_id=NULLIF(?,''), x=?, y=?, z_index=? WHERE project_id=? AND node_id=?",
					Args: []any{change.GroupID, change.X, change.Y, change.ZIndex, projectID, change.NodeID},
				})
			} else {
				statements = append(statements, sqlite.Statement{
					SQL:  "UPDATE canvas_nodes SET group_id=NULLIF(?,'') WHERE project_id=? AND node_id=?",
					Args: []any{change.GroupID, projectID, change.NodeID},
				})
			}
		}
		pruneStatements := deleteEmptyGroupsStatements(projectID, pruneIDs)
		statements = append(statements, pruneStatements...)
		statements = append(statements, platform.TouchProjectStatement(projectID, now))

		txResults, opErr := service.store.Transaction(ctx, statements)
		if opErr != nil {
			return opErr
		}
		deletedIDs := make([]string, 0)
		pruneOffset := len(groupsToCreate) + len(applied)
		for index, groupID := range pruneIDs {
			if pruneOffset+index < len(txResults) && txResults[pruneOffset+index].Changes > 0 {
				deletedIDs = append(deletedIDs, groupID)
			}
		}
		if len(applied) == 0 && len(deletedIDs) == 0 {
			return nil
		}

		createdIDs := make([]string, len(groupsToCreate))
		for index, group := range groupsToCreate {
			createdIDs[index] = group.ID
		}
		deletedSet := make(map[string]bool, len(deletedIDs))
		for _, id := range deletedIDs {
			deletedSet[id] = true
		}
		sharedLiveGroupID := func(changes []CanvasGroupMemberChange) string {
			if len(changes) == 0 {
				return ""
			}
			candidate := changes[0].GroupID
			if candidate == "" || deletedSet[candidate] {
				return ""
			}
			for _, change := range changes[1:] {
				if change.GroupID != candidate {
					return ""
				}
			}
			return candidate
		}
		targetGroupID := sharedLiveGroupID(applied)
		if targetGroupID == "" {
			targetGroupID = sharedLiveGroupID(previous)
		}
		result = ApplyCanvasGroupMembershipResult{
			Changed:         true,
			AppliedChanges:  applied,
			PreviousChanges: previous,
			AffectedGroups:  affectedGroups,
			CreatedGroupIDs: createdIDs,
			DeletedGroupIDs: deletedIDs,
			TargetGroupID:   targetGroupID,
		}
		return nil
	})
	if err != nil {
		return ApplyCanvasGroupMembershipResult{}, err
	}
	if result.Changed {
		service.publishCanvas(projectID)
	}
	return result, nil
}
