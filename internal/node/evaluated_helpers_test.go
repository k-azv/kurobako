package node_test

import (
	"context"
	"testing"

	"github.com/k-azv/kurobako/internal/generation"
	"github.com/k-azv/kurobako/internal/node"
)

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
