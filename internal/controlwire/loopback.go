package controlwire

import (
	"context"
	"errors"
	"fmt"
	"net"
	"net/http"
	"time"
)

var ErrLoopbackOnly = errors.New("controlwire: control channel only allows loopback addresses")

// NewLoopbackClient constructs an HTTP client hardened for the local control channel:
//   - Proxy: nil bypasses HTTP_PROXY/HTTPS_PROXY/ALL_PROXY; without it, system proxies intercept
//     127.0.0.1 control traffic, break connectivity, or leak the Bearer token to the proxy
//     (guarded by TestCLIStatusOnlineRelativeDataDirAndProxyBypass).
//   - DialContext (dialLoopbackOnly): checks every resolved IP is loopback before dialing; without
//     it, a tampered control.json or DNS record can direct Bearer-authenticated requests off-host
//     (guarded by controlwire_test.go).
//   - CheckRedirect: returns http.ErrUseLastResponse to reject 3xx redirects; without it, a hostile
//     or misconfigured listener could redirect and replay Authorization: Bearer to another origin.
func NewLoopbackClient(timeout time.Duration) *http.Client {
	return &http.Client{
		Timeout: timeout,
		Transport: &http.Transport{
			Proxy:                 nil,
			DialContext:           dialLoopbackOnly,
			IdleConnTimeout:       30 * time.Second,
			ExpectContinueTimeout: time.Second,
		},
		CheckRedirect: func(*http.Request, []*http.Request) error {
			return http.ErrUseLastResponse
		},
	}
}

func dialLoopbackOnly(ctx context.Context, network, address string) (net.Conn, error) {
	host, port, err := net.SplitHostPort(address)
	if err != nil {
		return nil, fmt.Errorf("controlwire: split loopback address %q: %w", address, err)
	}
	addrs, err := net.DefaultResolver.LookupIPAddr(ctx, host)
	if err != nil {
		return nil, fmt.Errorf("controlwire: resolve loopback host %q: %w", host, err)
	}
	if len(addrs) == 0 {
		return nil, fmt.Errorf("controlwire: loopback host %q resolved to no addresses", host)
	}
	for _, addr := range addrs {
		if !addr.IP.IsLoopback() {
			return nil, ErrLoopbackOnly
		}
	}
	dialer := &net.Dialer{Timeout: 2 * time.Second, KeepAlive: 30 * time.Second}
	var lastErr error
	for _, addr := range addrs {
		conn, err := dialer.DialContext(ctx, network, net.JoinHostPort(addr.String(), port))
		if err == nil {
			return conn, nil
		}
		lastErr = err
	}
	return nil, lastErr
}
