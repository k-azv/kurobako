package platform

import (
	"context"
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

var ErrLoopbackOnly = NewAppError("remote_loopback_only", nil)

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
		if redirectRequestCarriesBody(request) {
			return fmt.Errorf("platform: refused cross-origin redirect with request body")
		}
		stripSensitiveCredentialHeaders(request.Header)
	}
	return nil
}

func redirectRequestCarriesBody(request *http.Request) bool {
	if request == nil {
		return false
	}
	if request.GetBody != nil {
		return true
	}
	return request.Body != nil && request.Body != http.NoBody
}

var sensitiveCredentialHeaderNames = [...]string{
	"Authorization",
	"X-Api-Key",
	"X-Goog-Api-Key",
	"Cookie",
	"Proxy-Authorization",
}

func stripSensitiveCredentialHeaders(header http.Header) {
	for _, name := range sensitiveCredentialHeaderNames {
		header.Del(name)
	}
}

// CredentialScope 定义允许携带敏感认证头（Authorization / X-Api-Key / X-Goog-Api-Key / Cookie / Proxy-Authorization）的出站边界
// BaseURL 同源自动允许；AllowedHosts 为额外显式声明的官方域名，仅放行 HTTPS 且通配符须满足点号边界
type CredentialScope struct {
	BaseURL      string
	AllowedHosts []string
}

// Allows 判断目标 URL 是否落入凭据允许作用域；第三方 CDN 或非法地址返回 false
func (scope CredentialScope) Allows(target *url.URL) bool {
	if target == nil || target.Hostname() == "" {
		return false
	}
	scheme := strings.ToLower(target.Scheme)
	if scheme != "http" && scheme != "https" {
		return false
	}
	if base, err := url.Parse(strings.TrimSpace(scope.BaseURL)); err == nil {
		baseScheme, baseHost, baseOK := normalizedOrigin(base)
		targetScheme, targetHost, targetOK := normalizedOrigin(target)
		if baseOK && targetOK && baseScheme == targetScheme && baseHost == targetHost {
			return true
		}
	}
	for _, rule := range scope.AllowedHosts {
		if allowedHostMatches(rule, target) {
			return true
		}
	}
	return false
}

func normalizedOrigin(parsed *url.URL) (string, string, bool) {
	if parsed == nil {
		return "", "", false
	}
	scheme := strings.ToLower(parsed.Scheme)
	if scheme != "http" && scheme != "https" {
		return "", "", false
	}
	hostname := strings.ToLower(parsed.Hostname())
	if hostname == "" {
		return "", "", false
	}
	port := parsed.Port()
	if (scheme == "http" && port == "80") || (scheme == "https" && port == "443") {
		port = ""
	}
	if port != "" {
		return scheme, net.JoinHostPort(hostname, port), true
	}
	if strings.Contains(hostname, ":") {
		return scheme, "[" + hostname + "]", true
	}
	return scheme, hostname, true
}

func allowedHostMatches(rule string, target *url.URL) bool {
	rule = strings.TrimSpace(rule)
	if rule == "" || strings.ContainsAny(rule, "/\\@?#:") || strings.Contains(rule, "://") {
		return false
	}
	if strings.HasPrefix(rule, "*.") {
		suffix := strings.ToLower(rule[2:])
		if !validAllowedHostname(suffix) || !strings.EqualFold(target.Scheme, "https") {
			return false
		}
		host := strings.ToLower(target.Hostname())
		return strings.HasSuffix(host, "."+suffix) && len(host) > len(suffix)+1
	}
	if strings.Contains(rule, "*") || !strings.EqualFold(target.Scheme, "https") {
		return false
	}
	host := strings.ToLower(rule)
	return validAllowedHostname(host) && strings.EqualFold(target.Hostname(), host)
}

func validAllowedHostname(host string) bool {
	if host == "" || len(host) > 253 || !strings.Contains(host, ".") {
		return false
	}
	for _, label := range strings.Split(host, ".") {
		if label == "" || len(label) > 63 {
			return false
		}
		for index := 0; index < len(label); index++ {
			ch := label[index]
			isAlnum := (ch >= 'a' && ch <= 'z') || (ch >= '0' && ch <= '9')
			if !isAlnum && ch != '-' {
				return false
			}
			if ch == '-' && (index == 0 || index == len(label)-1) {
				return false
			}
		}
	}
	return true
}

// WrapCredentialScopedClient 返回浅拷贝并包裹首跳凭据剥离 Transport 与跨作用域重定向守卫的 *http.Client
// 不修改入参 base，兼容生产客户端、loopback 客户端与单元测试 mock RoundTripper；清空 Jar 避免 Cookie 越过作用域
func WrapCredentialScopedClient(base *http.Client, scope CredentialScope) *http.Client {
	if base == nil {
		base = &http.Client{}
	}
	inner := base.Transport
	if inner == nil {
		inner = http.DefaultTransport
	}
	cloned := *base
	cloned.Jar = nil
	cloned.Transport = &credentialScopeTransport{base: inner, scope: scope}
	cloned.CheckRedirect = func(request *http.Request, via []*http.Request) error {
		return guardCredentialScopedRedirect(scope, request, via)
	}
	return &cloned
}

type credentialScopeTransport struct {
	base  http.RoundTripper
	scope CredentialScope
}

func (transport *credentialScopeTransport) RoundTrip(request *http.Request) (*http.Response, error) {
	if request == nil || request.URL == nil {
		return transport.base.RoundTrip(request)
	}
	if !transport.scope.Allows(request.URL) || credentialsStripped(request.Context()) {
		cloned := request.Clone(request.Context())
		stripSensitiveCredentialHeaders(cloned.Header)
		return transport.base.RoundTrip(cloned)
	}
	return transport.base.RoundTrip(request)
}

func (transport *credentialScopeTransport) CloseIdleConnections() {
	if closer, ok := transport.base.(interface{ CloseIdleConnections() }); ok {
		closer.CloseIdleConnections()
	}
}

type credentialsStrippedContextKey struct{}

func credentialsStripped(ctx context.Context) bool {
	stripped, _ := ctx.Value(credentialsStrippedContextKey{}).(bool)
	return stripped
}

// 原地改写请求上下文：net/http 在重定向链中以 reqs[0].ctx 派生后续请求，改写 via[0] 才可跨跳持久锁定已剥离态
func markCredentialsStripped(request *http.Request) {
	if request == nil || credentialsStripped(request.Context()) {
		return
	}
	*request = *request.WithContext(context.WithValue(request.Context(), credentialsStrippedContextKey{}, true))
}

func guardCredentialScopedRedirect(scope CredentialScope, request *http.Request, via []*http.Request) error {
	if len(via) >= 10 {
		return fmt.Errorf("platform: stopped after 10 redirects")
	}
	if LoopbackGuardEnabled() && !IsLoopbackURL(request.URL.String()) {
		return ErrLoopbackOnly
	}
	if len(via) > 0 {
		leftOrigin := redirectChainLeftOrigin(request, via)
		leftScope := redirectChainLeftScope(scope, request, via)
		if leftOrigin && redirectRequestCarriesBody(request) {
			return fmt.Errorf("platform: refused cross-origin redirect with request body")
		}
		if leftOrigin || leftScope {
			stripSensitiveCredentialHeaders(request.Header)
			markCredentialsStripped(request)
			markCredentialsStripped(via[0])
		}
	}
	return nil
}

func redirectChainLeftScope(scope CredentialScope, request *http.Request, via []*http.Request) bool {
	if request == nil || !scope.Allows(request.URL) {
		return true
	}
	for _, previous := range via {
		if previous == nil || !scope.Allows(previous.URL) {
			return true
		}
	}
	return false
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
