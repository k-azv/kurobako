//go:build darwin

package cliinstall

import "golang.org/x/sys/unix"

// isReadOnlyMount checks the actual filesystem mount flags via statfs instead of banning every
// /Volumes/ path, so writable external disks remain eligible while read-only DMG mounts stay disabled.
func isReadOnlyMount(path string) bool {
	var stat unix.Statfs_t
	if err := unix.Statfs(path, &stat); err != nil {
		return false
	}
	return stat.Flags&unix.MNT_RDONLY != 0
}
