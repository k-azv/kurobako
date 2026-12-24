package platform

import (
	"crypto/rand"
	"crypto/subtle"
	"errors"
	"fmt"
	"net"
	"net/http"
	"net/url"
	"os"
	"path"
	"path/filepath"
	"strings"
	"sync"
)

const mediaPathPrefix = "/media/"

type MediaServer struct {
	root     string
	token    string
	rootFS   *os.Root
	listener net.Listener
	server   *http.Server

	originMu      sync.RWMutex
	uploadHandler http.Handler
	origins       map[string]bool

	thumbnails          thumbnailGenerations
	videoThumbnailSlots chan struct{}

	closeOnce sync.Once
	closeErr  error
}

func NewMediaServer(root string) (*MediaServer, error) {
	absolute, err := filepath.Abs(root)
	if err != nil {
		return nil, err
	}
	if err := os.MkdirAll(absolute, 0o700); err != nil {
		return nil, err
	}
	rootFS, err := os.OpenRoot(absolute)
	if err != nil {
		return nil, err
	}
	listener, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		rootFS.Close()
		return nil, err
	}
	media := &MediaServer{
		root:                absolute,
		token:               rand.Text(),
		rootFS:              rootFS,
		listener:            listener,
		videoThumbnailSlots: make(chan struct{}, videoThumbnailConcurrency()),
	}
	media.server = &http.Server{Handler: http.HandlerFunc(media.serve)}
	go func() {
		_ = media.server.Serve(listener)
	}()
	return media, nil
}

func (media *MediaServer) Root() string {
	return media.root
}

func (media *MediaServer) URL(relativePath string) string {
	return media.managedURL(mediaPathPrefix, relativePath)
}

func (media *MediaServer) managedURL(pathPrefix, relativePath string) string {
	cleaned := cleanManagedPath(relativePath)
	if cleaned == "" {
		return ""
	}
	address := media.listener.Addr().String()
	return (&url.URL{
		Scheme:   "http",
		Host:     address,
		Path:     pathPrefix + cleaned,
		RawQuery: url.Values{"token": {media.token}}.Encode(),
	}).String()
}

func (media *MediaServer) SetUploadHandler(handler http.Handler) {
	media.originMu.Lock()
	defer media.originMu.Unlock()
	media.uploadHandler = handler
}

func (media *MediaServer) RegisterOrigin(origin string) error {
	parsed, err := url.Parse(origin)
	if err != nil || parsed.Scheme == "" || parsed.Host == "" ||
		parsed.User != nil || (parsed.Path != "" && parsed.Path != "/") ||
		parsed.RawQuery != "" || parsed.Fragment != "" {
		return fmt.Errorf("platform: invalid media origin %q", origin)
	}
	media.originMu.Lock()
	defer media.originMu.Unlock()
	if media.origins == nil {
		media.origins = map[string]bool{}
	}
	media.origins[origin] = true
	return nil
}

func (media *MediaServer) UploadURL(origin string) string {
	_ = media.RegisterOrigin(origin)
	return "http://" + media.listener.Addr().String() + "/upload?token=" + media.token
}

func (media *MediaServer) serveUpload(response http.ResponseWriter, request *http.Request) {
	media.originMu.RLock()
	allowed := media.origins[request.Header.Get("Origin")]
	handler := media.uploadHandler
	media.originMu.RUnlock()
	if !allowed {
		http.Error(response, "forbidden origin", http.StatusForbidden)
		return
	}
	response.Header().Set("Access-Control-Allow-Origin", request.Header.Get("Origin"))
	response.Header().Set("Vary", "Origin")
	response.Header().Set("Cache-Control", "no-store")
	if request.Method == http.MethodOptions {
		response.Header().Set("Access-Control-Allow-Methods", "POST")
		response.Header().Set("Access-Control-Allow-Headers", "Content-Type")
		response.WriteHeader(http.StatusNoContent)
		return
	}
	if request.Method != http.MethodPost {
		response.Header().Set("Allow", "POST, OPTIONS")
		http.Error(response, "method not allowed", http.StatusMethodNotAllowed)
		return
	}
	if handler == nil {
		http.NotFound(response, request)
		return
	}
	handler.ServeHTTP(response, request)
}

func (media *MediaServer) serve(response http.ResponseWriter, request *http.Request) {
	if request.URL.Path == "/upload" || strings.HasPrefix(request.URL.Path, "/upload/") {
		provided := request.URL.Query().Get("token")
		if subtle.ConstantTimeCompare([]byte(provided), []byte(media.token)) != 1 {
			http.Error(response, "unauthorized", http.StatusUnauthorized)
			return
		}
		media.serveUpload(response, request)
		return
	}
	provided := request.URL.Query().Get("token")
	if subtle.ConstantTimeCompare([]byte(provided), []byte(media.token)) != 1 {
		http.Error(response, "unauthorized", http.StatusUnauthorized)
		return
	}
	origin := request.Header.Get("Origin")
	if media.setCORSHeaders(response, origin) && request.Method == http.MethodOptions {
		response.Header().Set("Access-Control-Allow-Methods", "GET, HEAD, OPTIONS")
		response.Header().Set("Access-Control-Allow-Headers", "Range")
		response.WriteHeader(http.StatusNoContent)
		return
	}
	if request.Method != http.MethodGet && request.Method != http.MethodHead {
		response.Header().Set("Allow", "GET, HEAD, OPTIONS")
		http.Error(response, "method not allowed", http.StatusMethodNotAllowed)
		return
	}
	var relativePath string
	thumbnail := false
	switch {
	case strings.HasPrefix(request.URL.Path, mediaPathPrefix):
		relativePath = strings.TrimPrefix(request.URL.Path, mediaPathPrefix)
	case strings.HasPrefix(request.URL.Path, thumbnailPathPrefix):
		relativePath = strings.TrimPrefix(request.URL.Path, thumbnailPathPrefix)
		thumbnail = true
	default:
		http.NotFound(response, request)
		return
	}
	if cleanManagedPath(relativePath) != relativePath {
		http.NotFound(response, request)
		return
	}
	// 无 CORS 的 <img> 预览响应会被浏览器强缓存，缺 Vary: Origin 会污染后续编辑器带 Origin 的 CORS 读取
	response.Header().Set("Vary", "Origin")
	file, err := media.rootFS.Open(relativePath)
	if err != nil {
		http.NotFound(response, request)
		return
	}
	defer file.Close()
	info, err := file.Stat()
	if err != nil || !info.Mode().IsRegular() {
		http.NotFound(response, request)
		return
	}
	if thumbnail {
		video := videoThumbnailSource(relativePath)
		// 视频缩略图只用于 <img> 封面，失败时不能回退原始视频字节；图片保留回退原图的既有行为
		thumbnailPath := media.thumbnail(request.Context(), relativePath, info, video)
		if thumbnailPath == "" {
			if video {
				http.NotFound(response, request)
				return
			}
		} else {
			thumbnailFile, openErr := media.rootFS.Open(thumbnailPath)
			if openErr != nil {
				if video {
					http.NotFound(response, request)
					return
				}
			} else {
				defer thumbnailFile.Close()
				thumbnailInfo, statErr := thumbnailFile.Stat()
				if statErr != nil {
					if video {
						http.NotFound(response, request)
						return
					}
				} else {
					file, info = thumbnailFile, thumbnailInfo
				}
			}
		}
	}
	// 受管文件归档后不可变，进程生命周期内同一 token 下允许浏览器强缓存
	response.Header().Set("Cache-Control", "private, max-age=31536000, immutable")
	response.Header().Set("ETag", fmt.Sprintf("\"%x-%x\"", info.ModTime().UnixNano(), info.Size()))
	http.ServeContent(response, request, info.Name(), info.ModTime(), file)
}

func (media *MediaServer) setCORSHeaders(response http.ResponseWriter, origin string) bool {
	if origin == "" {
		return false
	}
	media.originMu.RLock()
	allowed := media.origins[origin]
	media.originMu.RUnlock()
	if !allowed {
		return false
	}
	response.Header().Set("Access-Control-Allow-Origin", origin)
	response.Header().Set("Access-Control-Expose-Headers", "Accept-Ranges, Content-Length, Content-Range")
	response.Header().Set("Vary", "Origin")
	return true
}

func videoThumbnailSource(relativePath string) bool {
	switch strings.ToLower(path.Ext(relativePath)) {
	case ".mp4", ".webm":
		return true
	default:
		return false
	}
}

func cleanManagedPath(relativePath string) string {
	relativePath = filepath.ToSlash(relativePath)
	if relativePath == "" ||
		relativePath == "." ||
		path.IsAbs(relativePath) ||
		strings.HasPrefix(relativePath, "../") ||
		strings.Contains(relativePath, "/../") ||
		strings.Contains(relativePath, "\\") ||
		strings.ContainsRune(relativePath, 0) ||
		path.Clean(relativePath) != relativePath {
		return ""
	}
	return relativePath
}

func (media *MediaServer) Close() error {
	media.closeOnce.Do(func() {
		serverErr := media.server.Close()
		listenerErr := media.listener.Close()
		if errors.Is(listenerErr, net.ErrClosed) {
			listenerErr = nil
		}
		rootErr := media.rootFS.Close()
		media.closeErr = errors.Join(listenerErr, serverErr, rootErr)
	})
	return media.closeErr
}
