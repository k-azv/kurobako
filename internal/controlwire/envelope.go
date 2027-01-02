package controlwire

const (
	EnvelopeSchema  = "kurobako.cli/v1"
	HealthPath      = "/v1/health"
	OpsPrefix       = "/v1/ops/"
	OpStatus        = "status"
	OpNodeSubmit    = "node.submit"
	OpTaskList      = "task.list"
	OpTaskGet       = "task.get"
	OpTaskWait      = "task.wait"
	OpTaskCancel    = "task.cancel"
	OpTaskAbandon   = "task.abandon"
	MaxRequestBytes = 4 << 20
)

type ErrorIssue struct {
	Code   string            `json:"code"`
	Field  string            `json:"field,omitempty"`
	Params map[string]string `json:"params,omitempty"`
}

type APIError struct {
	Code      string            `json:"code"`
	Message   string            `json:"message"`
	Params    map[string]string `json:"params,omitempty"`
	Issues    []ErrorIssue      `json:"issues,omitempty"`
	Retryable bool              `json:"retryable"`
	Hint      string            `json:"hint,omitempty"`
}

type Envelope[T any] struct {
	Schema   string    `json:"schema"`
	OK       bool      `json:"ok"`
	Data     *T        `json:"data,omitempty"`
	Warnings []string  `json:"warnings,omitempty"`
	Error    *APIError `json:"error,omitempty"`
}

type ErrorEnvelope struct {
	Schema string    `json:"schema"`
	OK     bool      `json:"ok"`
	Error  *APIError `json:"error"`
}
