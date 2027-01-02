package cli

import (
	"bytes"
	"encoding/json"
	"io"

	"github.com/k-azv/kurobako/internal/controlwire"
)

func writeJSON(w io.Writer, pretty bool, value any) error {
	var buf bytes.Buffer
	enc := json.NewEncoder(&buf)
	enc.SetEscapeHTML(false)
	if pretty {
		enc.SetIndent("", "  ")
	}
	if err := enc.Encode(value); err != nil {
		return err
	}
	_, err := w.Write(buf.Bytes())
	return err
}

func writeOK(w io.Writer, pretty bool, data any, warnings []string) error {
	env := struct {
		Schema   string   `json:"schema"`
		OK       bool     `json:"ok"`
		Data     any      `json:"data"`
		Warnings []string `json:"warnings,omitempty"`
	}{
		Schema:   controlwire.EnvelopeSchema,
		OK:       true,
		Data:     data,
		Warnings: warnings,
	}
	return writeJSON(w, pretty, env)
}

func writeError(w io.Writer, pretty bool, apiErr controlwire.APIError) error {
	env := controlwire.ErrorEnvelope{
		Schema: controlwire.EnvelopeSchema,
		OK:     false,
		Error:  &apiErr,
	}
	return writeJSON(w, pretty, env)
}

func writeErrorWithData(w io.Writer, pretty bool, apiErr controlwire.APIError, data json.RawMessage) error {
	if len(bytes.TrimSpace(data)) == 0 {
		return writeError(w, pretty, apiErr)
	}
	env := struct {
		Schema string                `json:"schema"`
		OK     bool                  `json:"ok"`
		Data   json.RawMessage       `json:"data"`
		Error  *controlwire.APIError `json:"error"`
	}{
		Schema: controlwire.EnvelopeSchema,
		OK:     false,
		Data:   data,
		Error:  &apiErr,
	}
	return writeJSON(w, pretty, env)
}
