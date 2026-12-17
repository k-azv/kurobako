package undo_test

import (
	"context"
	"encoding/json"
	"testing"

	"github.com/k-azv/kurobako/internal/generation"
	"github.com/k-azv/kurobako/internal/node"
)

func wireSignature(references []node.ReferenceSlot) string {
	type entry struct {
		SourceNodeID string `json:"source_node_id"`
		AssetID      string `json:"asset_id"`
		Role         string `json:"role"`
	}
	entries := make([]entry, 0, len(references))
	for _, slot := range references {
		if slot.Kind != "node_reference" {
			continue
		}
		role := slot.Role
		if role == "" {
			role = "reference"
		}
		entries = append(entries, entry{SourceNodeID: slot.SourceNodeID, AssetID: slot.AssetID, Role: role})
	}
	raw, _ := json.Marshal(entries)
	return string(raw)
}

func validateNodeConfigStored(t *testing.T, ctx context.Context, nodes *node.Service, nodeID string) (generation.ValidationResult, error) {
	t.Helper()
	config, err := nodes.GetNodeConfig(ctx, nodeID)
	if err != nil {
		return generation.ValidationResult{}, err
	}
	return generation.ValidationResult{
		Valid:    config.Evaluated.CanSubmit,
		Errors:   config.Evaluated.SubmitErrors,
		Warnings: config.Evaluated.Warnings,
	}, nil
}
