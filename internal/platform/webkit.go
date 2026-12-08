package platform

import (
	"runtime"

	"github.com/egoist/mygo"
)

func ConfigureWebKitGPU() {
	if runtime.GOOS == "linux" {
		mygo.App.SetDMABUFRenderer(mygo.DMABUFRendererAuto)
	}
}
