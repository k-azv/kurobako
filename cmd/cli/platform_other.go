//go:build !windows

package main

func handlePlatformArgs(_ []string) (bool, int) {
	return false, 0
}
