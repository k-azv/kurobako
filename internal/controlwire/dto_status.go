package controlwire

type StatusRequest struct{}

type ViewportPoint struct {
	X float64 `json:"x"`
	Y float64 `json:"y"`
}

type ActiveWorkspace struct {
	ProjectID       string        `json:"project_id"`
	SelectedNodeIDs []string      `json:"selected_node_ids"`
	SelectedGroupID *string       `json:"selected_group_id"`
	ViewportCenter  ViewportPoint `json:"viewport_center"`
	Zoom            float64       `json:"zoom"`
}

type StatusResult struct {
	Online          bool             `json:"online"`
	Version         string           `json:"version"`
	DataDir         string           `json:"data_dir"`
	ActiveWorkspace *ActiveWorkspace `json:"active_workspace"`
}

type HealthResult struct {
	OK      bool   `json:"ok"`
	Version string `json:"version"`
	DataDir string `json:"data_dir"`
	PID     int    `json:"pid"`
}
