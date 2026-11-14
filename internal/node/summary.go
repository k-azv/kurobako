package node

import (
	"context"
	"sort"
	"strings"

	"github.com/k-azv/kurobako/internal/asset"
)

// ProjectSummary describes the node and media totals of one project and its cover.
type ProjectSummary struct {
	NodeCount      int    `json:"node_count"`
	AssetCount     int    `json:"asset_count"`
	CoverMediaURL  string `json:"cover_media_url"`
	CoverMediaKind string `json:"cover_media_kind"`
}

// ProjectSummary returns the summary for one project.
func (service *Service) ProjectSummary(ctx context.Context, projectID string) (ProjectSummary, error) {
	summaries, err := service.ProjectSummaries(ctx, []string{projectID})
	if err != nil {
		return ProjectSummary{}, err
	}
	return summaries[projectID], nil
}

// ProjectSummaries returns summaries for the requested projects. Missing projects map to zero values.
func (service *Service) ProjectSummaries(ctx context.Context, projectIDs []string) (map[string]ProjectSummary, error) {
	return service.ProjectSummariesWithNodeOrder(ctx, projectIDs, nil)
}

// ProjectSummariesWithNodeOrder returns summaries using the supplied node order
// for cover selection. Nodes absent from a project's order retain storage order.
func (service *Service) ProjectSummariesWithNodeOrder(ctx context.Context, projectIDs []string, nodeOrder map[string][]string) (map[string]ProjectSummary, error) {
	summaries := make(map[string]ProjectSummary, len(projectIDs))
	uniqueIDs := make([]string, 0, len(projectIDs))
	for _, projectID := range projectIDs {
		if _, ok := summaries[projectID]; ok {
			continue
		}
		summaries[projectID] = ProjectSummary{}
		uniqueIDs = append(uniqueIDs, projectID)
	}
	if len(uniqueIDs) == 0 {
		return summaries, nil
	}
	placeholders := strings.TrimSuffix(strings.Repeat("?,", len(uniqueIDs)), ",")
	args := make([]any, len(uniqueIDs))
	for index, projectID := range uniqueIDs {
		args[index] = projectID
	}

	rows, err := service.store.Query(ctx, `SELECT project_id,COUNT(*) FROM nodes
		WHERE project_id IN (`+placeholders+`) GROUP BY project_id`, args...)
	if err != nil {
		return nil, err
	}
	for _, row := range rows.Values {
		projectID := row[0].(string)
		summary := summaries[projectID]
		summary.NodeCount = int(row[1].(int64))
		summaries[projectID] = summary
	}

	type coverCandidate struct {
		projectID string
		nodeID    string
		kind      string
		assetID   string
	}
	rows, err = service.store.Query(ctx, `SELECT nodes.project_id,nodes.id,nodes.type,COALESCE(nodes.current_asset_id,'')
		FROM nodes
		WHERE nodes.project_id IN (`+placeholders+`) AND nodes.type IN ('image','video') AND COALESCE(nodes.current_asset_id,'')<>''
		ORDER BY nodes.project_id,CASE nodes.type WHEN 'image' THEN 0 ELSE 1 END,nodes.rowid`, args...)
	if err != nil {
		return nil, err
	}
	candidates := make([]coverCandidate, 0, len(rows.Values))
	assetIDs := make([]string, 0, len(rows.Values))
	for _, row := range rows.Values {
		candidate := coverCandidate{
			projectID: row[0].(string),
			nodeID:    row[1].(string),
			kind:      row[2].(string),
			assetID:   row[3].(string),
		}
		candidates = append(candidates, candidate)
		assetIDs = append(assetIDs, candidate.assetID)
	}
	ranks := make(map[string]map[string]int, len(nodeOrder))
	for projectID, nodeIDs := range nodeOrder {
		projectRanks := make(map[string]int, len(nodeIDs))
		for index, nodeID := range nodeIDs {
			if _, exists := projectRanks[nodeID]; !exists {
				projectRanks[nodeID] = index
			}
		}
		ranks[projectID] = projectRanks
	}
	sort.SliceStable(candidates, func(leftIndex, rightIndex int) bool {
		left := candidates[leftIndex]
		right := candidates[rightIndex]
		if left.projectID != right.projectID {
			return left.projectID < right.projectID
		}
		if left.kind != right.kind {
			return left.kind == "image"
		}
		leftRank, leftListed := ranks[left.projectID][left.nodeID]
		rightRank, rightListed := ranks[right.projectID][right.nodeID]
		if leftListed != rightListed {
			return leftListed
		}
		if leftListed && leftRank != rightRank {
			return leftRank < rightRank
		}
		return false
	})
	previews, err := service.assets.GetMediaPreviews(ctx, assetIDs)
	if err != nil {
		return nil, err
	}
	for _, candidate := range candidates {
		summary := summaries[candidate.projectID]
		if summary.CoverMediaURL != "" {
			continue
		}
		preview, ok := previews[candidate.assetID]
		if !ok || preview.MediaURL == "" {
			continue
		}
		summary.CoverMediaURL = preview.MediaURL
		summary.CoverMediaKind = candidate.kind
		summaries[candidate.projectID] = summary
	}

	for _, projectID := range uniqueIDs {
		assets, err := service.assets.ListProjectAssets(ctx, projectID)
		if err != nil {
			return nil, err
		}
		summary := summaries[projectID]
		summary.AssetCount = len(assets)
		if summary.CoverMediaURL == "" {
			summary.CoverMediaURL, summary.CoverMediaKind = mediaCover(service.assets, assets)
		}
		summaries[projectID] = summary
	}
	return summaries, nil
}

func mediaCover(assetService *asset.Service, assets []asset.Asset) (string, string) {
	for _, kind := range []string{"image", "video"} {
		for _, assetRecord := range assets {
			if assetRecord.Kind != kind {
				continue
			}
			preview := assetService.Preview(assetRecord)
			if preview != nil && preview.MediaURL != "" {
				return preview.MediaURL, kind
			}
		}
	}
	return "", ""
}
