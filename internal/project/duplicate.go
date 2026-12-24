package project

import (
	"context"
	"errors"
	"fmt"
	"strconv"
	"strings"
	"time"
	"unicode/utf16"

	"github.com/egoist/mygo/plugins/sqlite"
	"github.com/k-azv/kurobako/internal/platform"
)

const maxProjectNameUTF16Units = 120

type ClonePlan struct {
	Statements []sqlite.Statement
	NodeIDMap  map[string]string
}

type Duplication interface {
	PrepareClone(ctx context.Context, srcProjectID, dstProjectID string, nodeOrder []string, now int64) (ClonePlan, error)
}

type canvasCloneRow struct {
	nodeID  string
	x       float64
	y       float64
	width   float64
	height  float64
	zIndex  int
	groupID string
}

func (service *Service) DuplicateProject(ctx context.Context, id, copySuffix string) (duplicated Project, err error) {
	ctx, finish := service.tracer.Start(ctx, "duplicate-project")
	defer func() { finish(err) }()

	var committed Project
	err = service.store.WithWrite(ctx, func(ctx context.Context) error {
		source, operationErr := service.getProjectRow(ctx, id)
		if operationErr != nil {
			return operationErr
		}
		existing, operationErr := service.projectNames(ctx)
		if operationErr != nil {
			return operationErr
		}
		name := nextDuplicateName(source.Name, copySuffix, existing, maxProjectNameUTF16Units)
		layouts, nodeOrder, operationErr := service.cloneCanvasLayout(ctx, id)
		if operationErr != nil {
			return operationErr
		}
		sourceGroups, operationErr := service.loadProjectCanvasGroupsLocked(ctx, id)
		if operationErr != nil {
			return operationErr
		}
		if service.duplication == nil {
			return errors.New("project: duplication dependencies are required")
		}
		now := time.Now().UnixMilli()
		dstProjectID, operationErr := newID()
		if operationErr != nil {
			return operationErr
		}
		plan, operationErr := service.duplication.PrepareClone(ctx, id, dstProjectID, nodeOrder, now)
		if operationErr != nil {
			return operationErr
		}
		groupIDMap := make(map[string]string, len(sourceGroups))
		statements := make([]sqlite.Statement, 0, 1+len(plan.Statements)+len(sourceGroups)+len(layouts))
		statements = append(statements, sqlite.Statement{
			SQL:  "INSERT INTO projects(id, name, viewport_x, viewport_y, viewport_zoom, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
			Args: []any{dstProjectID, name, source.Viewport.X, source.Viewport.Y, source.Viewport.Zoom, now, now},
		})
		statements = append(statements, plan.Statements...)
		for _, group := range sourceGroups {
			newGroupID, idErr := newID()
			if idErr != nil {
				return idErr
			}
			groupIDMap[group.ID] = newGroupID
			cloned := group
			cloned.ID = newGroupID
			cloned.ProjectID = dstProjectID
			cloned.CreatedAt = now
			cloned.UpdatedAt = now
			statements = append(statements, insertCanvasGroupStatement(cloned))
		}
		for _, layout := range layouts {
			mappedNodeID, ok := plan.NodeIDMap[layout.nodeID]
			if !ok || mappedNodeID == "" {
				return fmt.Errorf("project: duplicate missing node mapping for canvas node %s", layout.nodeID)
			}
			mappedGroupID := ""
			if layout.groupID != "" {
				var groupOK bool
				mappedGroupID, groupOK = groupIDMap[layout.groupID]
				if !groupOK || mappedGroupID == "" {
					return fmt.Errorf("project: duplicate missing group mapping for canvas group %s", layout.groupID)
				}
			}
			statements = append(statements, sqlite.Statement{
				SQL:  "INSERT INTO canvas_nodes(node_id,project_id,x,y,width,height,z_index,group_id) VALUES(?,?,?,?,?,?,?,NULLIF(?,''))",
				Args: []any{mappedNodeID, dstProjectID, layout.x, layout.y, layout.width, layout.height, layout.zIndex, mappedGroupID},
			})
		}
		if _, operationErr = service.store.Transaction(ctx, statements); operationErr != nil {
			return operationErr
		}
		committed = Project{
			ID:        dstProjectID,
			Name:      name,
			Viewport:  source.Viewport,
			CreatedAt: now,
			UpdatedAt: now,
		}
		return nil
	})
	if err != nil {
		return Project{}, err
	}
	loaded, loadErr := service.GetProject(ctx, committed.ID)
	service.changes.Publish(platform.Change{
		Resource: platform.ProjectResource,
		ID:       committed.ID,
		Kind:     "created",
	})
	if loadErr != nil {
		// Why: Transaction 已提交后不能把复制报告为失败，否则调用方丢失克隆卡片焦点且前端收不到 created 刷新；回退返回提交基线
		return committed, nil
	}
	return loaded, nil
}

func (service *Service) projectNames(ctx context.Context) (map[string]bool, error) {
	rows, err := service.store.Query(ctx, "SELECT name FROM projects")
	if err != nil {
		return nil, err
	}
	names := make(map[string]bool, len(rows.Values))
	for _, row := range rows.Values {
		if len(row) != 1 {
			return nil, fmt.Errorf("project: expected one project name column")
		}
		name, ok := row[0].(string)
		if !ok {
			return nil, fmt.Errorf("project: stored project name has unexpected type %T", row[0])
		}
		names[name] = true
	}
	return names, nil
}

func (service *Service) loadProjectCanvasGroupsLocked(ctx context.Context, projectID string) ([]CanvasGroup, error) {
	rows, err := service.store.Query(ctx,
		`SELECT `+canvasGroupSelectColumns+` FROM canvas_groups WHERE project_id=? ORDER BY z_index ASC, rowid ASC`,
		projectID,
	)
	if err != nil {
		return nil, err
	}
	groups := make([]CanvasGroup, 0, len(rows.Values))
	for _, row := range rows.Values {
		group, parseErr := canvasGroupFromRow(row)
		if parseErr != nil {
			return nil, parseErr
		}
		groups = append(groups, group)
	}
	return groups, nil
}

func (service *Service) cloneCanvasLayout(ctx context.Context, projectID string) ([]canvasCloneRow, []string, error) {
	rows, err := service.store.Query(ctx, `SELECT node_id,x,y,width,height,z_index,COALESCE(group_id,'')
		FROM canvas_nodes WHERE project_id=? ORDER BY z_index ASC, rowid ASC`, projectID)
	if err != nil {
		return nil, nil, err
	}
	layouts := make([]canvasCloneRow, 0, len(rows.Values))
	nodeOrder := make([]string, 0, len(rows.Values))
	for _, row := range rows.Values {
		if len(row) != 7 {
			return nil, nil, fmt.Errorf("project: expected 7 canvas clone columns, got %d", len(row))
		}
		nodeID, nodeOK := row[0].(string)
		x, xOK := row[1].(float64)
		y, yOK := row[2].(float64)
		width, widthOK := row[3].(float64)
		height, heightOK := row[4].(float64)
		groupID, groupOK := row[6].(string)
		if !nodeOK || !xOK || !yOK || !widthOK || !heightOK || !groupOK {
			return nil, nil, errors.New("project: stored canvas clone layout has unexpected column types")
		}
		zIndex, zErr := canvasZIndex(row[5])
		if zErr != nil {
			return nil, nil, zErr
		}
		layouts = append(layouts, canvasCloneRow{
			nodeID: nodeID, x: x, y: y, width: width, height: height, zIndex: zIndex, groupID: groupID,
		})
		nodeOrder = append(nodeOrder, nodeID)
	}
	return layouts, nodeOrder, nil
}

func nextDuplicateName(baseName, suffix string, existing map[string]bool, maxUnits int) string {
	suffix = strings.TrimSpace(suffix)
	for counter := 1; ; counter++ {
		suffixPart := ""
		if suffix != "" {
			suffixPart = " " + suffix
		}
		if counter > 1 {
			if suffixPart == "" {
				suffixPart = " " + strconv.Itoa(counter)
			} else {
				suffixPart += " " + strconv.Itoa(counter)
			}
		}
		candidate := composeDuplicateName(baseName, suffixPart, maxUnits)
		if !existing[candidate] {
			return candidate
		}
	}
}

func composeDuplicateName(baseName, suffixPart string, maxUnits int) string {
	budget := maxUnits - utf16Units(suffixPart)
	if budget < 0 {
		budget = 0
	}
	prefix := strings.TrimRight(truncateUTF16(baseName, budget), " ")
	if prefix == "" {
		return strings.TrimLeft(suffixPart, " ")
	}
	return prefix + suffixPart
}

func runeUTF16Units(r rune) int {
	units := utf16.RuneLen(r)
	if units <= 0 {
		return 1
	}
	return units
}

func utf16Units(value string) int {
	units := 0
	for _, r := range value {
		units += runeUTF16Units(r)
	}
	return units
}

func truncateUTF16(value string, maxUnits int) string {
	if maxUnits <= 0 {
		return ""
	}
	units := 0
	for index, r := range value {
		runeUnits := runeUTF16Units(r)
		if units+runeUnits > maxUnits {
			return value[:index]
		}
		units += runeUnits
	}
	return value
}
