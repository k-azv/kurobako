package control

import (
	"bytes"
	"context"
	"crypto/rand"
	"crypto/subtle"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"time"

	"github.com/k-azv/kurobako/internal/app"
	"github.com/k-azv/kurobako/internal/controlwire"
)

const (
	defaultShutdownTimeout  = 1 * time.Second
	defaultWorkspaceTimeout = 300 * time.Millisecond
	snapshotReadTimeout     = 500 * time.Millisecond
	readHeaderTimeout       = 5 * time.Second
	idleTimeout             = 60 * time.Second
)

type Options struct {
	Services         *app.Services
	DataDir          string
	Version          string
	ActiveWorkspace  func(context.Context) (*controlwire.ActiveWorkspace, error)
	ShutdownTimeout  time.Duration
	WorkspaceTimeout time.Duration
}

type opHandler func(w http.ResponseWriter, r *http.Request)

type Server struct {
	opts             Options
	dataDir          string
	version          string
	token            string
	shutdownTimeout  time.Duration
	workspaceTimeout time.Duration
	listener         net.Listener
	httpServer       *http.Server
	serveDone        chan struct{}

	// waitCtx 仅用于停服时立即唤醒阻塞中的等待处理器，与快照读上下文分离
	waitCtx    context.Context
	cancelWait context.CancelFunc

	mu        sync.RWMutex
	closing   bool
	ops       map[string]opHandler
	closeOnce sync.Once
	closeErr  error
}

func Start(opts Options) (*Server, error) {
	if strings.TrimSpace(opts.DataDir) == "" {
		return nil, errors.New("control: data directory is required")
	}
	dataDir, err := filepath.Abs(opts.DataDir)
	if err != nil {
		return nil, fmt.Errorf("control: resolve data directory: %w", err)
	}
	if err := controlwire.EnsurePrivateDir(dataDir); err != nil {
		return nil, err
	}
	shutdownTimeout := opts.ShutdownTimeout
	if shutdownTimeout <= 0 {
		shutdownTimeout = defaultShutdownTimeout
	}
	workspaceTimeout := opts.WorkspaceTimeout
	if workspaceTimeout <= 0 {
		workspaceTimeout = defaultWorkspaceTimeout
	}
	version := strings.TrimSpace(opts.Version)
	if version == "" {
		version = "dev"
	}
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		return nil, fmt.Errorf("control: listen on loopback: %w", err)
	}
	waitCtx, cancelWait := context.WithCancel(context.Background())
	s := &Server{
		opts:             opts,
		dataDir:          dataDir,
		version:          version,
		token:            rand.Text(),
		shutdownTimeout:  shutdownTimeout,
		workspaceTimeout: workspaceTimeout,
		listener:         ln,
		serveDone:        make(chan struct{}),
		waitCtx:          waitCtx,
		cancelWait:       cancelWait,
		ops:              map[string]opHandler{},
	}
	s.httpServer = &http.Server{
		Handler:           http.HandlerFunc(s.serveHTTP),
		ReadHeaderTimeout: readHeaderTimeout,
		IdleTimeout:       idleTimeout,
	}
	registerStatusOp(s)
	registerAssetOps(s)
	registerLibraryOps(s)
	registerProjectOps(s)
	registerModelOps(s)
	registerTaskOps(s)
	registerCanvasOps(s)
	registerNodeOps(s)

	go func() {
		defer close(s.serveDone)
		_ = s.httpServer.Serve(ln)
	}()

	disc := controlwire.Discovery{
		SchemaVersion: controlwire.DiscoverySchemaVersion,
		Addr:          ln.Addr().String(),
		Token:         s.token,
		PID:           os.Getpid(),
		Version:       s.version,
		DataDir:       s.dataDir,
		StartedAt:     time.Now().UTC().Format(time.RFC3339Nano),
	}
	if err := controlwire.WriteDiscoveryAtomic(s.dataDir, disc); err != nil {
		_ = s.CloseForQuit(context.Background())
		return nil, err
	}
	return s, nil
}

func (s *Server) WaitDone() <-chan struct{} {
	return s.waitCtx.Done()
}

func (s *Server) IsClosing() bool {
	s.mu.RLock()
	closing := s.closing
	s.mu.RUnlock()
	return closing
}

// SnapshotContext 返回脱离等待取消链路的独立有界读上下文；MyGo SQLite 会拒绝已取消的 context
func (s *Server) SnapshotContext() (context.Context, context.CancelFunc) {
	return context.WithTimeout(context.Background(), snapshotReadTimeout)
}

// CloseForQuit 幂等执行不可逆停服：校令牌删发现文件 -> 置 closing 并唤醒等待 -> 限时 Shutdown/Close 兜底
func (s *Server) CloseForQuit(ctx context.Context) error {
	if s == nil {
		return nil
	}
	s.closeOnce.Do(func() {
		removeErr := controlwire.RemoveDiscoveryIfTokenMatches(s.dataDir, s.token)
		s.mu.Lock()
		s.closing = true
		s.mu.Unlock()
		s.cancelWait()

		var shutdownErr error
		if ctx != nil && ctx.Err() != nil {
			shutdownErr = s.httpServer.Close()
		} else {
			budget := s.shutdownTimeout
			if ctx != nil {
				if deadline, ok := ctx.Deadline(); ok {
					if remaining := time.Until(deadline); remaining > 0 && remaining < budget {
						budget = remaining
					}
				}
			}
			shutdownCtx, cancel := context.WithTimeout(context.Background(), budget)
			defer cancel()
			if err := s.httpServer.Shutdown(shutdownCtx); err != nil {
				shutdownErr = errors.Join(err, s.httpServer.Close())
			}
		}
		<-s.serveDone
		if errors.Is(shutdownErr, http.ErrServerClosed) {
			shutdownErr = nil
		}
		s.closeErr = errors.Join(removeErr, shutdownErr)
	})
	return s.closeErr
}

func (s *Server) serveHTTP(w http.ResponseWriter, r *http.Request) {
	// 所有路由（含 /v1/health）必须先通过 Bearer 常量时间鉴权
	if !s.authorized(r) {
		writeWireError(w, controlwire.CodeControlAuthFailed, nil, nil, "", "")
		return
	}
	if s.IsClosing() {
		writeWireError(w, controlwire.CodeDesktopShuttingDown, nil, nil, "", "")
		return
	}
	if r.URL.Path == controlwire.HealthPath {
		if r.Method != http.MethodGet {
			writeWireError(w, controlwire.CodeMethodNotAllowed, nil, nil, "", "")
			return
		}
		writeJSONEnvelope(w, http.StatusOK, controlwire.Envelope[controlwire.HealthResult]{
			Schema: controlwire.EnvelopeSchema,
			OK:     true,
			Data: &controlwire.HealthResult{
				OK:      true,
				Version: s.version,
				DataDir: s.dataDir,
				PID:     os.Getpid(),
			},
		})
		return
	}
	opName, ok := strings.CutPrefix(r.URL.Path, controlwire.OpsPrefix)
	if !ok || opName == "" || strings.Contains(opName, "/") {
		writeWireError(w, controlwire.CodeUnknownOp, nil, nil, "", "")
		return
	}
	if r.Method != http.MethodPost {
		writeWireError(w, controlwire.CodeMethodNotAllowed, nil, nil, "", "")
		return
	}
	s.mu.RLock()
	handler, exists := s.ops[opName]
	s.mu.RUnlock()
	if !exists {
		writeWireError(w, controlwire.CodeUnknownOp, map[string]string{"op": opName}, nil, "", "")
		return
	}
	handler(w, r)
}

func (s *Server) authorized(r *http.Request) bool {
	auth := strings.TrimSpace(r.Header.Get("Authorization"))
	if len(auth) < 7 || !strings.EqualFold(auth[:7], "Bearer ") {
		return false
	}
	token := strings.TrimSpace(auth[7:])
	return subtle.ConstantTimeCompare([]byte(token), []byte(s.token)) == 1
}

func registerOp[Req, Resp any](s *Server, name string, fn func(context.Context, Req) (Resp, error)) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.ops[name] = func(w http.ResponseWriter, r *http.Request) {
		body, err := io.ReadAll(http.MaxBytesReader(w, r.Body, controlwire.MaxRequestBytes))
		if err != nil {
			apiErr, status := toWireError(err)
			writeAPIError(w, status, apiErr)
			return
		}
		var req Req
		if len(bytes.TrimSpace(body)) > 0 {
			dec := json.NewDecoder(bytes.NewReader(body))
			dec.DisallowUnknownFields()
			if err := dec.Decode(&req); err != nil {
				writeWireError(w, controlwire.CodeInvalidJSON, nil, nil, "", "")
				return
			}
			var trailing any
			if err := dec.Decode(&trailing); err != io.EOF {
				writeWireError(w, controlwire.CodeInvalidJSON, nil, nil, "", "")
				return
			}
		}
		ctx, stop := context.WithCancel(r.Context())
		defer stop()
		unregister := context.AfterFunc(s.waitCtx, stop)
		defer unregister()

		resp, err := fn(ctx, req)
		if err != nil {
			var respErr *wireResponseError
			if errors.As(err, &respErr) {
				writeErrorWithData(w, respErr.status, respErr.apiErr, respErr.data)
				return
			}
			apiErr, status := toWireError(err)
			writeAPIError(w, status, apiErr)
			return
		}
		if s.IsClosing() {
			writeWireError(w, controlwire.CodeDesktopShuttingDown, nil, nil, "", "")
			return
		}
		writeJSONEnvelope(w, http.StatusOK, controlwire.Envelope[Resp]{
			Schema: controlwire.EnvelopeSchema,
			OK:     true,
			Data:   &resp,
		})
	}
}

func writeWireError(w http.ResponseWriter, code string, params map[string]string, issues []controlwire.ErrorIssue, message, hint string) {
	apiErr, status := controlwire.ResolveError(code, params, issues, message, hint)
	writeAPIError(w, status, apiErr)
}

type wireResponseError struct {
	apiErr controlwire.APIError
	status int
	data   any
}

func (e *wireResponseError) Error() string {
	return e.apiErr.Code
}

func newWireResponseError(code string, params map[string]string, message string, data any) error {
	apiErr, status := controlwire.ResolveError(code, params, nil, message, "")
	return &wireResponseError{apiErr: apiErr, status: status, data: data}
}

func writeErrorWithData(w http.ResponseWriter, status int, apiErr controlwire.APIError, data any) {
	if data == nil {
		writeAPIError(w, status, apiErr)
		return
	}
	writeJSONEnvelope(w, status, struct {
		Schema string                `json:"schema"`
		OK     bool                  `json:"ok"`
		Data   any                   `json:"data"`
		Error  *controlwire.APIError `json:"error"`
	}{
		Schema: controlwire.EnvelopeSchema,
		OK:     false,
		Data:   data,
		Error:  &apiErr,
	})
}

func writeAPIError(w http.ResponseWriter, status int, apiErr controlwire.APIError) {
	writeJSONEnvelope(w, status, controlwire.ErrorEnvelope{
		Schema: controlwire.EnvelopeSchema,
		OK:     false,
		Error:  &apiErr,
	})
}

func writeJSONEnvelope(w http.ResponseWriter, status int, payload any) {
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.WriteHeader(status)
	var buf bytes.Buffer
	enc := json.NewEncoder(&buf)
	enc.SetEscapeHTML(false)
	if err := enc.Encode(payload); err != nil {
		return
	}
	_, _ = w.Write(buf.Bytes())
}
