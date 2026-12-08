package platform

import (
	"os"
	"runtime"
)

// 必须在 MyGo 初始化 GTK 前调用，以让原生文件对话框接入桌面 portal
func ConfigureFileDialogs() error {
	if runtime.GOOS != "linux" {
		return nil
	}
	if _, set := os.LookupEnv("GTK_USE_PORTAL"); set {
		return nil
	}
	return os.Setenv("GTK_USE_PORTAL", "1")
}
