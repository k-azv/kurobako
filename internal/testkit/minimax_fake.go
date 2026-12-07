package testkit

import (
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
	"time"
)

// MiniMaxRequest captures an incoming HTTP request received by MiniMaxFakeServer.
type MiniMaxRequest struct {
	Method string
	Path   string
	Query  string
	Auth   string
	Body   []byte
	JSON   map[string]any
}

// MiniMaxFault configures an error or latency injection rule for a route.
// Remaining > 0 applies the fault N times before clearing; <= 0 keeps it active.
type MiniMaxFault struct {
	Status      int
	ContentType string
	Body        string
	Delay       time.Duration
	Remaining   int
}

type miniMaxTask struct {
	version int
	status  string
	fileID  string
}

// MiniMaxFakeServer is a concurrency-safe httptest.Server stubbing MiniMax
// image, audio, video (V1/V2), voice, file upload/retrieve, chat, and media
// download endpoints.
type MiniMaxFakeServer struct {
	srv *httptest.Server

	mu               sync.Mutex
	seq              int64
	requests         []MiniMaxRequest
	faults           map[string]MiniMaxFault
	tasks            map[string]*miniMaxTask
	files            map[string]string
	initialV1Status  string
	initialV2Status  string
	useDownloadURL   bool
	retrieveFallback bool
	wrapV2Query      bool
	imageBytes       []byte
	audioBytes       []byte
	videoBytes       []byte
}

// NewMiniMaxFakeServer starts a MiniMaxFakeServer and registers t.Cleanup(srv.Close).
func NewMiniMaxFakeServer(t *testing.T) *MiniMaxFakeServer {
	t.Helper()
	fake := &MiniMaxFakeServer{
		faults:          make(map[string]MiniMaxFault),
		tasks:           make(map[string]*miniMaxTask),
		files:           make(map[string]string),
		initialV1Status: "Success",
		initialV2Status: "queued",
		imageBytes:      PNG(4, 4),
		audioBytes:      MinimalWAV(),
		videoBytes:      []byte("\x00\x00\x00\x18ftypisom\x00\x00\x02\x00isomiso2MP4DATA"),
	}
	fake.srv = httptest.NewServer(http.HandlerFunc(fake.serveHTTP))
	t.Cleanup(fake.srv.Close)
	return fake
}

// URL returns the base URL of the fake server.
func (f *MiniMaxFakeServer) URL() string { return f.srv.URL }

// SetFault installs an error or delay rule for path (exact or trailing-"/" prefix).
func (f *MiniMaxFakeServer) SetFault(path string, fault MiniMaxFault) {
	f.mu.Lock()
	f.faults[path] = fault
	f.mu.Unlock()
}

// ClearFault removes any injected fault for path.
func (f *MiniMaxFakeServer) ClearFault(path string) {
	f.mu.Lock()
	delete(f.faults, path)
	f.mu.Unlock()
}

// SetTaskStatus overrides or seeds a V1/V2 task status ("queued", "running",
// "succeeded", "cancelled", "expired", or V1 "Success"/"Processing").
func (f *MiniMaxFakeServer) SetTaskStatus(taskID, status string) {
	f.mu.Lock()
	defer f.mu.Unlock()
	if task, ok := f.tasks[taskID]; ok {
		task.status = status
		return
	}
	version := 2
	if strings.HasPrefix(taskID, "v1-") {
		version = 1
	}
	f.tasks[taskID] = &miniMaxTask{version: version, status: status, fileID: "9007199254740993001"}
}

// CompleteQueued transitions all queued/processing V1 and V2 tasks to success.
func (f *MiniMaxFakeServer) CompleteQueued() {
	f.mu.Lock()
	defer f.mu.Unlock()
	for _, task := range f.tasks {
		if task.version == 1 && (task.status == "Queueing" || task.status == "Preparing" || task.status == "Processing") {
			task.status = "Success"
		}
		if task.version == 2 && (task.status == "queued" || task.status == "running") {
			task.status = "succeeded"
		}
	}
}

// SetInitialV1Status sets the initial status of newly created V1 video tasks.
func (f *MiniMaxFakeServer) SetInitialV1Status(status string) {
	f.mu.Lock()
	f.initialV1Status = status
	f.mu.Unlock()
}

// SetInitialV2Status sets the initial status of newly created V2 video tasks.
func (f *MiniMaxFakeServer) SetInitialV2Status(status string) {
	f.mu.Lock()
	f.initialV2Status = status
	f.mu.Unlock()
}

// SetUseDownloadURL toggles returning download URLs instead of inline data.
func (f *MiniMaxFakeServer) SetUseDownloadURL(useURL bool) {
	f.mu.Lock()
	f.useDownloadURL = useURL
	f.mu.Unlock()
}

// SetRetrieveFallback makes /v1/files/retrieve return an empty download_url.
func (f *MiniMaxFakeServer) SetRetrieveFallback(fallback bool) {
	f.mu.Lock()
	f.retrieveFallback = fallback
	f.mu.Unlock()
}

// SetWrapV2Query toggles wrapping /v2/query/video_generation/{id} inside {"task": ...}.
func (f *MiniMaxFakeServer) SetWrapV2Query(wrap bool) {
	f.mu.Lock()
	f.wrapV2Query = wrap
	f.mu.Unlock()
}

// SetMediaBytes overrides the image, audio, or video payloads served by the fake.
func (f *MiniMaxFakeServer) SetMediaBytes(imageBytes, audioBytes, videoBytes []byte) {
	f.mu.Lock()
	if imageBytes != nil {
		f.imageBytes = append([]byte(nil), imageBytes...)
	}
	if audioBytes != nil {
		f.audioBytes = append([]byte(nil), audioBytes...)
	}
	if videoBytes != nil {
		f.videoBytes = append([]byte(nil), videoBytes...)
	}
	f.mu.Unlock()
}

// Requests returns recorded requests matching path (empty matches all; trailing "/" matches prefix).
func (f *MiniMaxFakeServer) Requests(path string) []MiniMaxRequest {
	f.mu.Lock()
	defer f.mu.Unlock()
	var out []MiniMaxRequest
	for _, req := range f.requests {
		if matchRoute(path, req.Path) {
			out = append(out, req)
		}
	}
	return out
}

// Count returns the number of recorded requests matching path (or total if empty).
func (f *MiniMaxFakeServer) Count(path string) int { return len(f.Requests(path)) }

// ResetRequests clears all recorded requests.
func (f *MiniMaxFakeServer) ResetRequests() {
	f.mu.Lock()
	f.requests = nil
	f.mu.Unlock()
}

func matchRoute(pattern, target string) bool {
	return pattern == "" || pattern == target || (strings.HasSuffix(pattern, "/") && strings.HasPrefix(target, pattern))
}

func (f *MiniMaxFakeServer) takeFault(path string) (MiniMaxFault, bool) {
	f.mu.Lock()
	defer f.mu.Unlock()
	for key, fault := range f.faults {
		if !matchRoute(key, path) {
			continue
		}
		if fault.Remaining > 0 {
			fault.Remaining--
			if fault.Remaining == 0 {
				delete(f.faults, key)
			} else {
				f.faults[key] = fault
			}
		}
		return fault, true
	}
	return MiniMaxFault{}, false
}

func (f *MiniMaxFakeServer) serveHTTP(w http.ResponseWriter, r *http.Request) {
	body, _ := io.ReadAll(r.Body)
	var parsed map[string]any
	if len(body) > 0 && strings.Contains(r.Header.Get("Content-Type"), "application/json") {
		_ = json.Unmarshal(body, &parsed)
	}
	f.mu.Lock()
	f.requests = append(f.requests, MiniMaxRequest{
		Method: r.Method, Path: r.URL.Path, Query: r.URL.RawQuery,
		Auth: r.Header.Get("Authorization"), Body: body, JSON: parsed,
	})
	useURL, fallback, wrap := f.useDownloadURL, f.retrieveFallback, f.wrapV2Query
	img, aud, vid := f.imageBytes, f.audioBytes, f.videoBytes
	f.mu.Unlock()

	if fault, ok := f.takeFault(r.URL.Path); ok && f.applyFault(w, r, fault) {
		return
	}

	okBase := map[string]any{"status_code": 0, "status_msg": "success"}
	switch {
	case r.Method == http.MethodPost && r.URL.Path == "/v1/get_voice":
		writeJSON(w, http.StatusOK, map[string]any{
			"base_resp":    okBase,
			"system_voice": []map[string]string{{"voice_id": "sys-voice-1", "voice_name": "System Voice 1"}},
		})
	case r.Method == http.MethodPost && r.URL.Path == "/v1/image_generation":
		data := map[string]any{"image_base64": []string{base64.StdEncoding.EncodeToString(img)}}
		if useURL {
			data = map[string]any{"image_urls": []string{f.srv.URL + "/media/out.png"}}
		}
		writeJSON(w, http.StatusOK, map[string]any{"base_resp": okBase, "data": data})
	case r.Method == http.MethodPost && (r.URL.Path == "/v1/images/generations" || r.URL.Path == "/v1/images/edits"):
		item := map[string]any{"b64_json": base64.StdEncoding.EncodeToString(img)}
		if useURL {
			item = map[string]any{"url": f.srv.URL + "/media/out.png"}
		}
		writeJSON(w, http.StatusOK, map[string]any{"data": []map[string]any{item}})
	case r.Method == http.MethodPost && (r.URL.Path == "/v1/t2a_v2" || r.URL.Path == "/v1/music_generation"):
		val := hex.EncodeToString(aud)
		if useURL {
			val = f.srv.URL + "/media/out.wav"
		}
		writeJSON(w, http.StatusOK, map[string]any{"base_resp": okBase, "data": map[string]any{"audio": val}})
	case r.Method == http.MethodPost && r.URL.Path == "/v1/video_generation":
		taskID, _ := f.createTask(1, "/media/v1.mp4")
		writeJSON(w, http.StatusOK, map[string]any{"task_id": taskID, "base_resp": okBase})
	case r.Method == http.MethodGet && r.URL.Path == "/v1/query/video_generation":
		f.handleV1Query(w, r.URL.Query().Get("task_id"), okBase)
	case r.Method == http.MethodPost && r.URL.Path == "/v1/files/upload":
		f.mu.Lock()
		f.seq++
		fileID := fmt.Sprintf("900719925474099%04d", f.seq)
		f.files[fileID] = "/media/out.mp4"
		f.mu.Unlock()
		w.Header().Set("Content-Type", "application/json")
		_, _ = fmt.Fprintf(w, `{"file":{"file_id":%s},"base_resp":{"status_code":0,"status_msg":"success"}}`, fileID)
	case r.Method == http.MethodGet && r.URL.Path == "/v1/files/retrieve":
		f.mu.Lock()
		mediaPath := f.files[r.URL.Query().Get("file_id")]
		f.mu.Unlock()
		if mediaPath == "" {
			http.NotFound(w, r)
			return
		}
		dlURL := f.srv.URL + mediaPath
		if fallback {
			dlURL = ""
		}
		writeJSON(w, http.StatusOK, map[string]any{"file": map[string]any{"download_url": dlURL}, "base_resp": okBase})
	case r.Method == http.MethodGet && r.URL.Path == "/v1/files/retrieve_content":
		writeMedia(w, "video/mp4", vid)
	case r.Method == http.MethodPost && r.URL.Path == "/v2/video_generation":
		taskID, _ := f.createTask(2, "")
		writeJSON(w, http.StatusOK, map[string]any{"task_id": taskID})
	case r.Method == http.MethodGet && strings.HasPrefix(r.URL.Path, "/v2/query/video_generation/"):
		f.handleV2Query(w, strings.TrimPrefix(r.URL.Path, "/v2/query/video_generation/"), wrap)
	case r.Method == http.MethodDelete && strings.HasPrefix(r.URL.Path, "/v2/video_generation/"):
		f.handleV2Cancel(w, strings.TrimPrefix(r.URL.Path, "/v2/video_generation/"))
	case r.Method == http.MethodPost && r.URL.Path == "/v1/chat/completions":
		w.Header().Set("Content-Type", "text/event-stream")
		_, _ = io.WriteString(w, "data: {\"choices\":[{\"delta\":{\"content\":\"OK\"},\"finish_reason\":\"stop\"}]}\n\n")
	case r.Method == http.MethodGet && strings.HasPrefix(r.URL.Path, "/media/"):
		f.serveMedia(w, r, img, aud, vid)
	default:
		http.NotFound(w, r)
	}
}

func (f *MiniMaxFakeServer) applyFault(w http.ResponseWriter, r *http.Request, fault MiniMaxFault) bool {
	if fault.Delay > 0 {
		timer := time.NewTimer(fault.Delay)
		select {
		case <-timer.C:
		case <-r.Context().Done():
			timer.Stop()
			return true
		}
	}
	if fault.Status == 0 && fault.Body == "" {
		return false
	}
	ct := fault.ContentType
	if ct == "" {
		ct = "application/json"
	}
	status := fault.Status
	if status == 0 {
		status = http.StatusOK
	}
	w.Header().Set("Content-Type", ct)
	w.WriteHeader(status)
	_, _ = io.WriteString(w, fault.Body)
	return true
}

func (f *MiniMaxFakeServer) createTask(version int, mediaPath string) (string, string) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.seq++
	if version == 1 {
		taskID := fmt.Sprintf("v1-video-%d", f.seq)
		fileID := fmt.Sprintf("900719925474099%04d", f.seq)
		f.files[fileID] = mediaPath
		f.tasks[taskID] = &miniMaxTask{version: 1, status: f.initialV1Status, fileID: fileID}
		return taskID, fileID
	}
	taskID := fmt.Sprintf("v2-video-%d", f.seq)
	f.tasks[taskID] = &miniMaxTask{version: 2, status: f.initialV2Status}
	return taskID, ""
}

func (f *MiniMaxFakeServer) lookupTask(taskID string) (miniMaxTask, bool) {
	f.mu.Lock()
	defer f.mu.Unlock()
	task := f.tasks[taskID]
	if task == nil {
		return miniMaxTask{}, false
	}
	return *task, true
}

func (f *MiniMaxFakeServer) handleV1Query(w http.ResponseWriter, taskID string, okBase map[string]any) {
	task, found := f.lookupTask(taskID)
	if !found || task.status == "expired" {
		writeJSON(w, http.StatusNotFound, map[string]any{
			"base_resp": map[string]any{"status_code": 2013, "status_msg": "invalid task_id"},
		})
		return
	}
	resp := map[string]any{"task_id": taskID, "status": task.status, "base_resp": okBase}
	if task.status == "Success" {
		resp["file_id"] = task.fileID
	}
	writeJSON(w, http.StatusOK, resp)
}

func (f *MiniMaxFakeServer) handleV2Query(w http.ResponseWriter, taskID string, wrap bool) {
	task, found := f.lookupTask(taskID)
	if found && task.status == "expired" {
		writeJSON(w, http.StatusBadRequest, map[string]any{
			"error": map[string]any{"code": "invalid_task_id", "message": "This task_id does not exist (2013)"},
		})
		return
	}
	if !found {
		writeJSON(w, http.StatusNotFound, map[string]any{"error": map[string]any{"message": "task not found"}})
		return
	}
	obj := map[string]any{"task_id": taskID, "status": task.status}
	if task.status == "succeeded" {
		obj["content"] = map[string]any{"url": f.srv.URL + "/media/v2.mp4"}
	}
	if wrap {
		writeJSON(w, http.StatusOK, map[string]any{"task": obj})
		return
	}
	writeJSON(w, http.StatusOK, obj)
}

func (f *MiniMaxFakeServer) handleV2Cancel(w http.ResponseWriter, taskID string) {
	f.mu.Lock()
	task := f.tasks[taskID]
	found := task != nil
	var status string
	if found {
		status = task.status
		if status == "queued" {
			task.status = "cancelled"
		}
	}
	f.mu.Unlock()
	if !found {
		writeJSON(w, http.StatusOK, map[string]any{"task_id": taskID, "status": "deleted", "action": "deleted"})
		return
	}
	if status == "running" || status == "processing" {
		writeJSON(w, http.StatusConflict, map[string]any{"error": map[string]any{"message": "cannot cancel running task"}})
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"task_id": taskID, "status": "cancelled", "action": "cancelled"})
}

func (f *MiniMaxFakeServer) serveMedia(w http.ResponseWriter, r *http.Request, img, aud, vid []byte) {
	switch {
	case strings.HasSuffix(r.URL.Path, ".png"):
		writeMedia(w, "image/png", img)
	case strings.HasSuffix(r.URL.Path, ".wav"):
		writeMedia(w, "audio/wav", aud)
	case strings.HasSuffix(r.URL.Path, ".mp4"):
		writeMedia(w, "video/mp4", vid)
	default:
		http.NotFound(w, r)
	}
}

func writeMedia(w http.ResponseWriter, contentType string, data []byte) {
	w.Header().Set("Content-Type", contentType)
	_, _ = w.Write(data)
}

func writeJSON(w http.ResponseWriter, status int, payload any) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(payload)
}
