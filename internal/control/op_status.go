package control

import (
	"context"

	"github.com/k-azv/kurobako/internal/controlwire"
)

func registerStatusOp(s *Server) {
	registerOp(s, controlwire.OpStatus, func(ctx context.Context, _ controlwire.StatusRequest) (controlwire.StatusResult, error) {
		ws := s.queryActiveWorkspace(ctx)
		if s.IsClosing() {
			return controlwire.StatusResult{}, ErrDesktopShuttingDown
		}
		return controlwire.StatusResult{
			Online:          true,
			Version:         s.version,
			DataDir:         s.dataDir,
			ActiveWorkspace: ws,
		}, nil
	})
}

func (s *Server) queryActiveWorkspace(ctx context.Context) *controlwire.ActiveWorkspace {
	if s.opts.ActiveWorkspace == nil {
		return nil
	}
	wsCtx, cancel := context.WithTimeout(ctx, s.workspaceTimeout)
	defer cancel()
	ws, err := s.opts.ActiveWorkspace(wsCtx)
	if err != nil || ws == nil || ws.ProjectID == "" {
		return nil
	}
	selected := ws.SelectedNodeIDs
	if selected == nil {
		selected = []string{}
	}
	return &controlwire.ActiveWorkspace{
		ProjectID:       ws.ProjectID,
		SelectedNodeIDs: selected,
		SelectedGroupID: ws.SelectedGroupID,
		ViewportCenter:  ws.ViewportCenter,
		Zoom:            ws.Zoom,
	}
}
