package platform

import (
	"runtime"

	"github.com/egoist/mygo"
)

// ConfigureWebKitGPU enables WebKitGTK's DMA-BUF renderer where MyGo can
// verify that the host supports it. A user-set WEBKIT_DISABLE_DMABUF_RENDERER
// keeps its value.
func ConfigureWebKitGPU() {
	if runtime.GOOS == "linux" {
		mygo.App.SetDMABUFRenderer(mygo.DMABUFRendererAuto)
	}
}
