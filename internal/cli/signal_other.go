//go:build windows

package cli

import "os"

func waitInterruptSignals() []os.Signal {
	return []os.Signal{os.Interrupt}
}
