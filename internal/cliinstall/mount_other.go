//go:build !darwin

package cliinstall

func isReadOnlyMount(string) bool {
	return false
}
