//go:build !(linux && (amd64 || arm64))

// TODO(mygo 1.0): MyGo 1.0 切换至 GTK 4 (GSK + 原生 GPU 帧回调 + wp_fractional_scale_v1) 后，删除 gtk3_window_linux.go、gtk3_window_other.go、gtk3_window_linux_test.go 及 desktop.go 中的 ConfigureGTK3Window 调用

package platform

// ConfigureGTK3Window 在非 Linux 或非 amd64/arm64 平台为空操作
func ConfigureGTK3Window(uintptr) {}
