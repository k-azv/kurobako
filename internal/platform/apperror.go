package platform

import (
	"encoding/json"
	"errors"
	"strings"
)

const (
	AppErrorPrefix     = "kurobako_err:"
	CodeInternalError  = "internal_error"
	CodeConfigValidate = "config_validation_failed"
)

type ErrorIssue struct {
	Code   string            `json:"code"`
	Field  string            `json:"field,omitempty"`
	Params map[string]string `json:"params,omitempty"`
}

type AppError struct {
	Code   string            `json:"code"`
	Params map[string]string `json:"params,omitempty"`
	Issues []ErrorIssue      `json:"issues,omitempty"`
	Err    error             `json:"-"`
}

func (err *AppError) Error() string {
	if err == nil {
		return ""
	}
	if err.Err != nil {
		return err.Code + ": " + err.Err.Error()
	}
	return err.Code
}

func (err *AppError) Unwrap() error {
	if err == nil {
		return nil
	}
	return err.Err
}

func NewAppError(code string, params map[string]string) *AppError {
	return &AppError{Code: code, Params: cloneErrorParams(params)}
}

func WrapAppError(code string, params map[string]string, cause error) *AppError {
	return &AppError{Code: code, Params: cloneErrorParams(params), Err: cause}
}

func NewValidationAppError(issues []ErrorIssue) *AppError {
	return &AppError{Code: CodeConfigValidate, Issues: cloneErrorIssues(issues)}
}

// AppErrorPayload 是跨 IPC 传输的脱敏结构化错误载荷
type AppErrorPayload struct {
	Code   string            `json:"code"`
	Params map[string]string `json:"params,omitempty"`
	Issues []ErrorIssue      `json:"issues,omitempty"`
}

func (err *AppError) Payload() *AppErrorPayload {
	if err == nil || strings.TrimSpace(err.Code) == "" {
		return nil
	}
	return &AppErrorPayload{
		Code:   err.Code,
		Params: cloneErrorParams(err.Params),
		Issues: cloneErrorIssues(err.Issues),
	}
}

func AsAppError(err error) (*AppError, bool) {
	var appErr *AppError
	if !errors.As(err, &appErr) || appErr == nil {
		return nil, false
	}
	return appErr, true
}

func EncodeAppError(err error) string {
	appErr, ok := AsAppError(err)
	if !ok || strings.TrimSpace(appErr.Code) == "" {
		appErr = &AppError{Code: CodeInternalError}
	}
	payload, marshalErr := json.Marshal(appErr)
	if marshalErr != nil {
		payload, _ = json.Marshal(&AppError{Code: CodeInternalError})
	}
	return AppErrorPrefix + string(payload)
}

// WireError 将绑定出口错误统一收敛为编码字符串，同时保留 Unwrap 以免破坏 errors.Is/As
func WireError(err error) error {
	if err == nil {
		return nil
	}
	var existing *encodedError
	if errors.As(err, &existing) {
		return err
	}
	return &encodedError{encoded: EncodeAppError(err), cause: err}
}

type encodedError struct {
	encoded string
	cause   error
}

func (err *encodedError) Error() string { return err.encoded }

func (err *encodedError) Unwrap() error { return err.cause }

func cloneErrorParams(params map[string]string) map[string]string {
	if len(params) == 0 {
		return nil
	}
	clone := make(map[string]string, len(params))
	for key, value := range params {
		clone[key] = value
	}
	return clone
}

func cloneErrorIssues(issues []ErrorIssue) []ErrorIssue {
	if len(issues) == 0 {
		return nil
	}
	clone := make([]ErrorIssue, len(issues))
	for index, issue := range issues {
		clone[index] = ErrorIssue{Code: issue.Code, Field: issue.Field, Params: cloneErrorParams(issue.Params)}
	}
	return clone
}
