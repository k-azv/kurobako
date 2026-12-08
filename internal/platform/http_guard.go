package platform

import (
	"context"
	"errors"
	"fmt"
	"net"
	"net/http"
	"net/url"
	"os"
	"strings"
	"sync"
	"sync/atomic"
	"time"
)

var ErrLoopbackOnly = errors.New("platform: non-loopback HTTP request blocked")

const loopbackGuardEnv = "KUROBAKO_LOOPBACK_ONLY"

var loopbackGuardEnabled atomic.Bool

func IsLoopbackURL(rawURL string) bool {
	parsed, err := url.Parse(rawURL)
	if err != nil {
		return false
	}
	if parsed.Scheme != "http" && parsed.Scheme != "https" {
		return false
	}
	host := parsed.Hostname()
	if host == "" {
		return false
	}
	if strings.EqualFold(host, "localhost") {
		return true
	}
	address := net.ParseIP(host)
	return address != nil && address.IsLoopback()
}

// 自带域名解析校验，防止恶意 DNS 或 hosts 将回环域名解析到远端地址
type loopbackTransport struct {
	base http.RoundTripper
}

func (transport *loopbackTransport) CloseIdleConnections() {
	if closer, ok := transport.base.(interface{ CloseIdleConnections() }); ok {
		closer.CloseIdleConnections()
	}
}

func WrapLoopbackTransport(base http.RoundTripper) http.RoundTripper {
	if base == nil {
		return &loopbackTransport{base: newLoopbackTransport()}
	}
	standard, ok := base.(*http.Transport)
	if !ok {
		return &loopbackTransport{base: base}
	}
	cloned := standard.Clone()
	cloned.Proxy = nil
	cloned.DialContext = dialLoopbackOnly
	return &loopbackTransport{base: cloned}
}

func newLoopbackTransport() *http.Transport {
	return &http.Transport{
		Proxy:                 nil,
		DialContext:           dialLoopbackOnly,
		ForceAttemptHTTP2:     true,
		MaxIdleConns:          16,
		IdleConnTimeout:       90 * time.Second,
		TLSHandshakeTimeout:   10 * time.Second,
		ExpectContinueTimeout: time.Second,
	}
}

func dialLoopbackOnly(ctx context.Context, network, address string) (net.Conn, error) {
	host, port, err := net.SplitHostPort(address)
	if err != nil {
		return nil, fmt.Errorf("platform: split loopback address %q: %w", address, err)
	}
	addresses, err := net.DefaultResolver.LookupIPAddr(ctx, host)
	if err != nil {
		return nil, fmt.Errorf("platform: resolve loopback host %q: %w", host, err)
	}
	if len(addresses) == 0 {
		return nil, fmt.Errorf("platform: loopback host %q resolved to no addresses", host)
	}
	for _, address := range addresses {
		if !address.IP.IsLoopback() {
			return nil, ErrLoopbackOnly
		}
	}
	dialer := &net.Dialer{Timeout: 30 * time.Second, KeepAlive: 30 * time.Second}
	var failed error
	for _, address := range addresses {
		connection, err := dialer.DialContext(ctx, network, net.JoinHostPort(address.String(), port))
		if err == nil {
			return connection, nil
		}
		failed = err
	}
	return nil, failed
}

func (transport *loopbackTransport) RoundTrip(request *http.Request) (*http.Response, error) {
	if request == nil || request.URL == nil || !IsLoopbackURL(request.URL.String()) {
		return nil, ErrLoopbackOnly
	}
	return transport.base.RoundTrip(request)
}

func NewLoopbackHTTPClient(timeout time.Duration) *http.Client {
	return &http.Client{
		Transport:     WrapLoopbackTransport(nil),
		Timeout:       timeout,
		CheckRedirect: guardLoopbackRedirect,
	}
}

func guardLoopbackRedirect(request *http.Request, via []*http.Request) error {
	return validateRedirect(request, via, true)
}

func guardHTTPRedirect(request *http.Request, via []*http.Request) error {
	return validateRedirect(request, via, LoopbackGuardEnabled())
}

func validateRedirect(request *http.Request, via []*http.Request, requireLoopback bool) error {
	if len(via) >= 10 {
		return fmt.Errorf("platform: stopped after 10 redirects")
	}
	if requireLoopback && !IsLoopbackURL(request.URL.String()) {
		return ErrLoopbackOnly
	}
	if len(via) > 0 && redirectChainLeftOrigin(request, via) {
		for _, name := range []string{"Authorization", "X-Api-Key", "X-Goog-Api-Key", "Cookie"} {
			request.Header.Del(name)
		}
	}
	return nil
}

// 一旦跳转离开初始 origin，即便后续跳回也继续剥离凭据
func redirectChainLeftOrigin(request *http.Request, via []*http.Request) bool {
	origin := via[0].URL
	if !sameOrigin(request.URL, origin) {
		return true
	}
	for _, previous := range via[1:] {
		if !sameOrigin(previous.URL, origin) {
			return true
		}
	}
	return false
}

func sameOrigin(left, right *url.URL) bool {
	return strings.EqualFold(left.Host, right.Host) && left.Scheme == right.Scheme
}

func SetLoopbackGuard(enabled bool) {
	loopbackGuardEnabled.Store(enabled)
}

func LoopbackGuardEnabled() bool {
	return loopbackGuardEnabled.Load() || os.Getenv(loopbackGuardEnv) == "1"
}

var installGuardMu sync.Mutex

func InstallLoopbackGuard() {
	SetLoopbackGuard(true)
	installGuardMu.Lock()
	defer installGuardMu.Unlock()
	if _, wrapped := http.DefaultTransport.(*loopbackTransport); !wrapped {
		http.DefaultTransport = WrapLoopbackTransport(http.DefaultTransport)
	}
	http.DefaultClient.CheckRedirect = guardLoopbackRedirect
}

func NewHTTPClient(timeout time.Duration) *http.Client {
	if LoopbackGuardEnabled() {
		return NewLoopbackHTTPClient(timeout)
	}
	return &http.Client{Timeout: timeout, CheckRedirect: guardHTTPRedirect}
}

var standardHTTPTransport = http.DefaultTransport.(*http.Transport)

func NewHTTPClientWithResponseHeaderTimeout(timeout time.Duration) *http.Client {
	if LoopbackGuardEnabled() {
		transport := newLoopbackTransport()
		transport.ResponseHeaderTimeout = timeout
		return &http.Client{Transport: &loopbackTransport{base: transport}, CheckRedirect: guardLoopbackRedirect}
	}
	transport := standardHTTPTransport.Clone()
	transport.ResponseHeaderTimeout = timeout
	return &http.Client{Transport: transport, CheckRedirect: guardHTTPRedirect}
}
