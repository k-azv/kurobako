package undo_test

import (
	"encoding/json"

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
