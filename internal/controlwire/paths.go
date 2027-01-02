package controlwire

import (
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
)

const (
	DefaultAppName         = "Kurobako"
	DataDirEnv             = "KUROBAKO_DATA_DIR"
	LockFileName           = "kurobako.lock"
	DiscoveryFileName      = "control.json"
	DiscoverySchemaVersion = 1
	maxDiscoveryBytes      = 64 * 1024
)

type Discovery struct {
	SchemaVersion int    `json:"schema_version"`
	Addr          string `json:"addr"`
	Token         string `json:"token"`
	PID           int    `json:"pid"`
	Version       string `json:"version"`
	DataDir       string `json:"data_dir"`
	StartedAt     string `json:"started_at"`
}

func ResolveDataDir(flagDir, appName string) (string, error) {
	return ResolveDataDirFrom(flagDir, appName, "")
}

func ResolveDataDirFrom(flagDir, appName, cwd string) (string, error) {
	raw := strings.TrimSpace(flagDir)
	if raw == "" {
		raw = strings.TrimSpace(os.Getenv(DataDirEnv))
	}
	if raw == "" {
		cfgDir, err := os.UserConfigDir()
		if err != nil {
			return "", fmt.Errorf("controlwire: resolve config directory: %w", err)
		}
		if strings.TrimSpace(appName) == "" {
			appName = DefaultAppName
		}
		raw = filepath.Join(cfgDir, appName)
	}
	return ResolvePathFrom(raw, cwd)
}

func ResolvePathFrom(raw, cwd string) (string, error) {
	if filepath.IsAbs(raw) {
		return filepath.Clean(raw), nil
	}
	if strings.TrimSpace(cwd) != "" {
		return filepath.Clean(filepath.Join(cwd, raw)), nil
	}
	abs, err := filepath.Abs(raw)
	if err != nil {
		return "", fmt.Errorf("controlwire: resolve absolute path %q: %w", raw, err)
	}
	return filepath.Clean(abs), nil
}

func EnsurePrivateDir(dir string) error {
	if strings.TrimSpace(dir) == "" {
		return errors.New("controlwire: data directory is required")
	}
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return fmt.Errorf("controlwire: create data directory: %w", err)
	}
	if err := os.Chmod(dir, 0o700); err != nil {
		return fmt.Errorf("controlwire: secure data directory: %w", err)
	}
	return nil
}

func DiscoveryPath(dataDir string) string {
	return filepath.Join(dataDir, DiscoveryFileName)
}

func WriteDiscoveryAtomic(dataDir string, d Discovery) error {
	if d.Addr == "" || d.Token == "" || d.DataDir == "" {
		return errors.New("controlwire: discovery addr, token, and data_dir are required")
	}
	if !isLoopbackHostPort(d.Addr) {
		return fmt.Errorf("controlwire: discovery addr %q is not loopback", d.Addr)
	}
	if err := EnsurePrivateDir(dataDir); err != nil {
		return err
	}
	if d.SchemaVersion == 0 {
		d.SchemaVersion = DiscoverySchemaVersion
	}
	payload, err := json.Marshal(d)
	if err != nil {
		return fmt.Errorf("controlwire: marshal discovery: %w", err)
	}
	tmpPath := filepath.Join(dataDir, fmt.Sprintf(".%s.%s.tmp", DiscoveryFileName, rand.Text()))
	file, err := os.OpenFile(tmpPath, os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0o600)
	if err != nil {
		return fmt.Errorf("controlwire: create temp discovery file: %w", err)
	}
	cleanup := func() {
		_ = file.Close()
		_ = os.Remove(tmpPath)
	}
	if _, err := file.Write(payload); err != nil {
		cleanup()
		return fmt.Errorf("controlwire: write discovery file: %w", err)
	}
	if err := file.Sync(); err != nil {
		cleanup()
		return fmt.Errorf("controlwire: sync discovery file: %w", err)
	}
	if err := file.Close(); err != nil {
		_ = os.Remove(tmpPath)
		return fmt.Errorf("controlwire: close discovery file: %w", err)
	}
	if err := os.Rename(tmpPath, DiscoveryPath(dataDir)); err != nil {
		_ = os.Remove(tmpPath)
		return fmt.Errorf("controlwire: publish discovery file: %w", err)
	}
	return nil
}

func ReadDiscovery(dataDir string) (Discovery, error) {
	path := DiscoveryPath(dataDir)
	info, err := os.Lstat(path)
	if err != nil {
		return Discovery{}, err
	}
	if info.Mode()&os.ModeSymlink != 0 || !info.Mode().IsRegular() {
		return Discovery{}, errors.New("controlwire: discovery file is not a regular file")
	}
	file, err := os.Open(path)
	if err != nil {
		return Discovery{}, err
	}
	defer file.Close()
	data, err := io.ReadAll(io.LimitReader(file, maxDiscoveryBytes+1))
	if err != nil {
		return Discovery{}, err
	}
	if len(data) > maxDiscoveryBytes {
		return Discovery{}, errors.New("controlwire: discovery file exceeds size limit")
	}
	var d Discovery
	if err := json.Unmarshal(data, &d); err != nil {
		return Discovery{}, fmt.Errorf("controlwire: parse discovery file: %w", err)
	}
	if d.SchemaVersion != DiscoverySchemaVersion {
		return Discovery{}, fmt.Errorf("controlwire: unsupported discovery schema_version %d", d.SchemaVersion)
	}
	if !isLoopbackHostPort(d.Addr) {
		return Discovery{}, fmt.Errorf("controlwire: discovery addr %q is not loopback", d.Addr)
	}
	if strings.TrimSpace(d.Token) == "" {
		return Discovery{}, errors.New("controlwire: discovery token is empty")
	}
	return d, nil
}

func RemoveDiscoveryIfTokenMatches(dataDir, expectedToken string) error {
	if expectedToken == "" {
		return nil
	}
	current, err := ReadDiscovery(dataDir)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return nil
		}
		return err
	}
	if subtle.ConstantTimeCompare([]byte(current.Token), []byte(expectedToken)) != 1 {
		return nil
	}
	if err := os.Remove(DiscoveryPath(dataDir)); err != nil && !errors.Is(err, os.ErrNotExist) {
		return fmt.Errorf("controlwire: remove discovery file: %w", err)
	}
	return nil
}

func isLoopbackHostPort(addr string) bool {
	host, _, err := net.SplitHostPort(addr)
	if err != nil {
		return false
	}
	ip := net.ParseIP(host)
	return ip != nil && ip.IsLoopback()
}
