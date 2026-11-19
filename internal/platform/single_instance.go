package platform

import (
	"bufio"
	"crypto/rand"
	"crypto/subtle"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"time"
)

const (
	singleInstanceFileName = "kurobako.lock"
	activationRetryWindow  = 2500 * time.Millisecond
	activationRetryDelay   = 20 * time.Millisecond
	activationDialTimeout  = 300 * time.Millisecond
	activationIOTimeout    = 750 * time.Millisecond
)

var errLockUnavailable = errors.New("platform: instance lock unavailable")

type instanceEndpoint struct {
	Addr  string `json:"addr"`
	Token string `json:"token"`
	PID   int    `json:"pid"`
}

// SingleInstance owns the per-data-directory OS lock and the loopback
// endpoint that activates the running instance.
type SingleInstance struct {
	file     *os.File
	listener net.Listener
	token    string

	closeOnce sync.Once
	closeErr  error
}

// AcquireSingleInstance acquires the lock in dataDir. When another process
// holds it, the function sends an activation request and returns
// (nil, false, nil). Permission or I/O failures return an error so startup
// fails closed. The lock file stays in place across releases.
func AcquireSingleInstance(dataDir string, onActivate func()) (*SingleInstance, bool, error) {
	if strings.TrimSpace(dataDir) == "" {
		return nil, false, errors.New("platform: data directory is required")
	}
	if err := os.MkdirAll(dataDir, 0o700); err != nil {
		return nil, false, fmt.Errorf("platform: create data directory: %w", err)
	}
	if err := os.Chmod(dataDir, 0o700); err != nil {
		return nil, false, fmt.Errorf("platform: secure data directory: %w", err)
	}
	lockPath := filepath.Join(dataDir, singleInstanceFileName)
	deadline := time.Now().Add(activationRetryWindow)
	var activationErr error
	for {
		file, err := os.OpenFile(lockPath, os.O_CREATE|os.O_RDWR, 0o600)
		if err != nil {
			return nil, false, fmt.Errorf("platform: open instance lock: %w", err)
		}
		lockErr := lockFile(file)
		if lockErr == nil {
			instance, err := initializeSingleInstance(file, onActivate)
			if err != nil {
				_ = unlockFile(file)
				_ = file.Close()
				return nil, false, err
			}
			return instance, true, nil
		}
		_ = file.Close()
		if !errors.Is(lockErr, errLockUnavailable) {
			return nil, false, lockErr
		}
		activationErr = activateInstance(lockPath)
		if activationErr == nil {
			return nil, false, nil
		}
		remaining := time.Until(deadline)
		if remaining <= 0 {
			return nil, false, fmt.Errorf("platform: data directory is locked and activation failed: %w", activationErr)
		}
		delay := min(activationRetryDelay, remaining)
		time.Sleep(delay)
	}
}

func initializeSingleInstance(file *os.File, onActivate func()) (*SingleInstance, error) {
	listener, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		return nil, fmt.Errorf("platform: listen for instance activation: %w", err)
	}
	instance := &SingleInstance{
		file:     file,
		listener: listener,
		token:    rand.Text(),
	}
	endpoint := instanceEndpoint{
		Addr:  listener.Addr().String(),
		Token: instance.token,
		PID:   os.Getpid(),
	}
	if err := file.Truncate(0); err != nil {
		_ = listener.Close()
		return nil, fmt.Errorf("platform: truncate instance lock: %w", err)
	}
	if _, err := file.Seek(0, io.SeekStart); err != nil {
		_ = listener.Close()
		return nil, fmt.Errorf("platform: seek instance lock: %w", err)
	}
	if err := json.NewEncoder(file).Encode(endpoint); err != nil {
		_ = listener.Close()
		return nil, fmt.Errorf("platform: write instance endpoint: %w", err)
	}
	if err := file.Sync(); err != nil {
		_ = listener.Close()
		return nil, fmt.Errorf("platform: sync instance endpoint: %w", err)
	}
	go instance.accept(onActivate)
	return instance, nil
}

func (instance *SingleInstance) accept(onActivate func()) {
	for {
		connection, err := instance.listener.Accept()
		if err != nil {
			return
		}
		instance.handleActivation(connection, onActivate)
	}
}

func (instance *SingleInstance) handleActivation(connection net.Conn, onActivate func()) {
	defer connection.Close()
	_ = connection.SetDeadline(time.Now().Add(activationIOTimeout))
	reader := bufio.NewReader(io.LimitReader(connection, 512))
	token, err := reader.ReadString('\n')
	if err != nil {
		return
	}
	token = strings.TrimSuffix(token, "\n")
	if subtle.ConstantTimeCompare([]byte(token), []byte(instance.token)) != 1 {
		return
	}
	if _, err := io.WriteString(connection, "ok\n"); err != nil {
		return
	}
	if onActivate != nil {
		go onActivate()
	}
}

func activateInstance(lockPath string) error {
	data, err := os.ReadFile(lockPath)
	if err != nil {
		return fmt.Errorf("read endpoint: %w", err)
	}
	var endpoint instanceEndpoint
	if err := json.Unmarshal(data, &endpoint); err != nil {
		return fmt.Errorf("parse endpoint: %w", err)
	}
	host, _, err := net.SplitHostPort(endpoint.Addr)
	if err != nil {
		return fmt.Errorf("parse endpoint address: %w", err)
	}
	ip := net.ParseIP(host)
	if ip == nil || !ip.IsLoopback() {
		return fmt.Errorf("endpoint host %q is not loopback", host)
	}
	if endpoint.Token == "" {
		return errors.New("endpoint token is empty")
	}
	connection, err := net.DialTimeout("tcp", endpoint.Addr, activationDialTimeout)
	if err != nil {
		return fmt.Errorf("connect endpoint: %w", err)
	}
	defer connection.Close()
	_ = connection.SetDeadline(time.Now().Add(activationIOTimeout))
	if _, err := io.WriteString(connection, endpoint.Token+"\n"); err != nil {
		return fmt.Errorf("send activation: %w", err)
	}
	reply, err := bufio.NewReader(io.LimitReader(connection, 16)).ReadString('\n')
	if err != nil {
		return fmt.Errorf("read activation response: %w", err)
	}
	if reply != "ok\n" {
		return fmt.Errorf("unexpected activation response %q", reply)
	}
	return nil
}

// Close releases the listener and OS lock. It does not remove the lock file.
func (instance *SingleInstance) Close() error {
	instance.closeOnce.Do(func() {
		listenerErr := instance.listener.Close()
		if errors.Is(listenerErr, net.ErrClosed) {
			listenerErr = nil
		}
		unlockErr := unlockFile(instance.file)
		fileErr := instance.file.Close()
		instance.closeErr = errors.Join(listenerErr, unlockErr, fileErr)
	})
	return instance.closeErr
}
