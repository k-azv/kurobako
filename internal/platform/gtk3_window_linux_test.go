//go:build linux && (amd64 || arm64)

package platform

import (
	"bytes"
	"encoding/binary"
	"os"
	"testing"
	"unsafe"
)

type fakeGdkFrameTimings struct {
	_   uint64
	raw [96]byte
}

func newFakeTimingsRing(t *testing.T, count int, initFn func(idx int, buf *[96]byte)) ([]*fakeGdkFrameTimings, func(int64) uintptr) {
	t.Helper()
	ring := make([]*fakeGdkFrameTimings, count)
	for i := range count {
		item := &fakeGdkFrameTimings{}
		if initFn != nil {
			initFn(i, &item.raw)
		}
		ring[i] = item
	}
	getTimings := func(frame int64) uintptr {
		if frame < 0 || int(frame) >= len(ring) || ring[frame] == nil {
			return 0
		}
		return uintptr(unsafe.Pointer(&ring[frame].raw[0]))
	}
	return ring, getTimings
}

func readFakeInt64(buf *[96]byte, offset int) int64 {
	return int64(binary.NativeEndian.Uint64(buf[offset : offset+8]))
}

func writeFakeInt64(buf *[96]byte, offset int, v int64) {
	binary.NativeEndian.PutUint64(buf[offset:offset+8], uint64(v))
}

func readRefreshAtOffset(t *testing.T, ring []*fakeGdkFrameTimings, offset int) func(uintptr) int64 {
	t.Helper()
	return func(timings uintptr) int64 {
		for _, item := range ring {
			if item != nil && uintptr(unsafe.Pointer(&item.raw[0])) == timings {
				return readFakeInt64(&item.raw, offset)
			}
		}
		t.Fatalf("unexpected timings pointer %#x", timings)
		return 0
	}
}

func TestRefreshIntervalMicros(t *testing.T) {
	t.Parallel()
	cases := []struct {
		name string
		mhz  int32
		want int64
	}{
		{name: "zero", mhz: 0, want: 0},
		{name: "negative", mhz: -60000, want: 0},
		{name: "60Hz", mhz: 60000, want: 16666},
		{name: "90Hz", mhz: 90000, want: 11111},
		{name: "144Hz", mhz: 144000, want: 6944},
	}
	for _, tc := range cases {
		if got := refreshIntervalMicros(tc.mhz); got != tc.want {
			t.Errorf("%s: refreshIntervalMicros(%d) = %d, want %d", tc.name, tc.mhz, got, tc.want)
		}
	}
}

func TestSyncFrameTimingsRingOffsetDiscovery(t *testing.T) {
	t.Parallel()
	cases := []struct {
		name          string
		getterOffset  int
		initFields    func(buf *[96]byte)
		wantLocked    int
		wantSuccess   bool
		wantOffset56  int64
		wantOffset48  int64
		wantUnchanged []int
	}{
		{
			name:         "offset 56 discovery and lock",
			getterOffset: 56,
			initFields: func(buf *[96]byte) {
				writeFakeInt64(buf, 0, 1)
				writeFakeInt64(buf, 8, 42)
				writeFakeInt64(buf, 48, 123456)
			},
			wantLocked:    56,
			wantSuccess:   true,
			wantOffset56:  11111,
			wantOffset48:  123456,
			wantUnchanged: []int{0, 8, 48},
		},
		{
			name:         "offset 48 discovery when offset 56 has non-zero field",
			getterOffset: 48,
			initFields: func(buf *[96]byte) {
				writeFakeInt64(buf, 0, 2)
				writeFakeInt64(buf, 56, 987654321)
			},
			wantLocked:    48,
			wantSuccess:   true,
			wantOffset56:  987654321,
			wantOffset48:  11111,
			wantUnchanged: []int{0, 56},
		},
		{
			name:         "offset 48 discovery when offset 56 is zero",
			getterOffset: 48,
			initFields: func(buf *[96]byte) {
				writeFakeInt64(buf, 0, 3)
			},
			wantLocked:    48,
			wantSuccess:   true,
			wantOffset56:  0,
			wantOffset48:  11111,
			wantUnchanged: []int{0, 56},
		},
		{
			name:         "incompatible ABI fuses to -1 without corrupting offsets 56 and 48",
			getterOffset: 64,
			initFields: func(buf *[96]byte) {
				writeFakeInt64(buf, 48, 0)
				writeFakeInt64(buf, 56, 0x1122334455667788)
			},
			wantLocked:   -1,
			wantSuccess:  false,
			wantOffset56: 0x1122334455667788,
			wantOffset48: 0,
		},
		{
			name:         "incompatible ABI with both offsets zero restores exact zeros",
			getterOffset: 64,
			initFields:   func(*[96]byte) {},
			wantLocked:   -1,
			wantSuccess:  false,
			wantOffset56: 0,
			wantOffset48: 0,
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			ring, getTimings := newFakeTimingsRing(t, 2, func(_ int, buf *[96]byte) {
				tc.initFields(buf)
			})
			before := make([][96]byte, len(ring))
			for i, item := range ring {
				before[i] = item.raw
			}

			offsetState := 0
			readRefresh := readRefreshAtOffset(t, ring, tc.getterOffset)
			got := syncFrameTimingsRing(0, 1, 11111, getTimings, readRefresh, &offsetState)
			if got != tc.wantSuccess {
				t.Fatalf("syncFrameTimingsRing() = %v, want %v", got, tc.wantSuccess)
			}
			if offsetState != tc.wantLocked {
				t.Fatalf("offsetState = %d, want %d", offsetState, tc.wantLocked)
			}
			for i, item := range ring {
				if v56 := readFakeInt64(&item.raw, 56); v56 != tc.wantOffset56 {
					t.Errorf("frame %d offset 56 = %d, want %d", i, v56, tc.wantOffset56)
				}
				if v48 := readFakeInt64(&item.raw, 48); v48 != tc.wantOffset48 {
					t.Errorf("frame %d offset 48 = %d, want %d", i, v48, tc.wantOffset48)
				}
				for _, off := range tc.wantUnchanged {
					if item.raw[off:off+8] == nil || !bytes.Equal(item.raw[off:off+8], before[i][off:off+8]) {
						t.Errorf("frame %d offset %d modified: got %x, want %x", i, off, item.raw[off:off+8], before[i][off:off+8])
					}
				}
			}

			// 熔断后再次调用不得再次探测或修改任何字节
			if tc.wantLocked == -1 {
				if syncFrameTimingsRing(0, 1, 16667, getTimings, readRefresh, &offsetState) {
					t.Fatal("fused state returned true")
				}
				for i, item := range ring {
					if item.raw != before[i] {
						t.Fatalf("frame %d mutated after ABI fuse", i)
					}
				}
			}
		})
	}
}

func TestSyncFrameTimingsRingHistoryAndMonitorSwitch(t *testing.T) {
	t.Parallel()
	const totalFrames = 24
	const currentCounter = int64(22)
	const historyStart = int64(0)
	const windowStart = int(currentCounter - frameTimingsHistoryWindow)

	ring, getTimings := newFakeTimingsRing(t, totalFrames, func(idx int, buf *[96]byte) {
		writeFakeInt64(buf, 8, int64(idx))
	})
	ring[windowStart+1] = nil // 校验历史窗口中存在 nil 项时可安全跳过

	offsetState := 0
	readRefresh := readRefreshAtOffset(t, ring, 56)

	intervals := []int64{16667, 11111, 6944}
	for _, wantInterval := range intervals {
		if !syncFrameTimingsRing(historyStart, currentCounter, wantInterval, getTimings, readRefresh, &offsetState) {
			t.Fatalf("syncFrameTimingsRing(%d) returned false", wantInterval)
		}
		if offsetState != 56 {
			t.Fatalf("offsetState = %d, want 56", offsetState)
		}
		for idx, item := range ring {
			if item == nil {
				continue
			}
			got := readFakeInt64(&item.raw, 56)
			if idx >= windowStart && idx <= int(currentCounter) {
				if got != wantInterval {
					t.Errorf("interval %d: frame %d refresh_interval = %d, want %d", wantInterval, idx, got, wantInterval)
				}
			} else if got != 0 {
				t.Errorf("interval %d: out-of-window frame %d modified to %d, want 0", wantInterval, idx, got)
			}
		}
	}
}

func TestConfigureGTK3WindowNoGTKInjection(t *testing.T) {
	t.Parallel()
	ConfigureGTK3Window(0)

	var dummyWidget [64]byte
	ConfigureGTK3Window(uintptr(unsafe.Pointer(&dummyWidget[0])))

	maps, err := os.ReadFile("/proc/self/maps")
	if err != nil {
		t.Fatalf("read /proc/self/maps: %v", err)
	}
	if bytes.Contains(maps, []byte("libgtk-3.so")) {
		t.Fatal("ConfigureGTK3Window loaded libgtk-3.so into Go test process")
	}
}
