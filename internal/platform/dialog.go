package platform

import (
	"os"
	"runtime"
)

// ConfigureFileDialogs opts GTK's native file dialogs into the desktop portal
// before MyGo initializes GTK. An explicit GTK_USE_PORTAL keeps its value.
func ConfigureFileDialogs() error {
	if runtime.GOOS != "linux" {
		return nil
	}
	if _, set := os.LookupEnv("GTK_USE_PORTAL"); set {
		return nil
	}
	return os.Setenv("GTK_USE_PORTAL", "1")
}
