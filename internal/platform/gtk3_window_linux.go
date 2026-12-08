//go:build linux && (amd64 || arm64)

// TODO(mygo 1.0): MyGo 1.0 切换至 GTK 4 (GSK + 原生 GPU 帧回调 + wp_fractional_scale_v1) 后，删除 gtk3_window_linux.go、gtk3_window_other.go、gtk3_window_linux_test.go 及 desktop.go 中的 ConfigureGTK3Window 调用

package platform

import (
	"image"
	"math"
	"sync"
	"unsafe"

	"github.com/ebitengine/purego"
)

const (
	// rtldNoLoad 为 glibc RTLD_NOLOAD，仅在目标共享库已加载时返回句柄
	rtldNoLoad = 0x4
	// wlSurfaceDamageOpcode 为 wl_surface.damage 请求序号
	wlSurfaceDamageOpcode = 2
	// frameTimingsHistoryWindow 为每次绘制同步的最近帧历史跨度
	frameTimingsHistoryWindow = 16
)

// GTK 3.24.24 在 GdkFrameTimings 结构体中新增 smoothed_frame_time 字段，使
// refresh_interval 字节偏移在 64 位平台上由 48 后移至 56（优先探测新版布局）
var candidateRefreshIntervalOffsets = [2]uintptr{56, 48}

var (
	gtk3InitOnce sync.Once
	gtk3Ready    bool

	cbIdleAttach uintptr
	cbWindowDraw uintptr

	// 仅在 GTK 主线程的 draw 回调内读写
	frameTimingsOffset int

	gtkWidgetGetType                  func() uintptr
	gtkWidgetSetAppPaintable          func(widget uintptr, paintable bool)
	gtkWidgetGetWindow                func(widget uintptr) uintptr
	gtkWidgetGetFrameClock            func(widget uintptr) uintptr
	gtkWidgetGetScaleFactor           func(widget uintptr) int32
	gdkWindowGetDisplay               func(window uintptr) uintptr
	gdkDisplayGetMonitorAtWindow      func(display, window uintptr) uintptr
	gdkMonitorGetRefreshRate          func(monitor uintptr) int32
	gdkFrameClockGetHistoryStart      func(clock uintptr) int64
	gdkFrameClockGetFrameCounter      func(clock uintptr) int64
	gdkFrameClockGetTimings           func(clock uintptr, frameCounter int64) uintptr
	gdkFrameTimingsGetRefreshInterval func(timings uintptr) int64
	gIdleAdd                          func(fn, data uintptr) uint32
	gTypeCheckInstanceIsA             func(instance, ifaceType uintptr) int32
	gObjectRef                        func(obj uintptr) uintptr
	gObjectUnref                      func(obj uintptr)
	gSignalConnectData                func(instance uintptr, signal *byte, handler, data, destroyData uintptr, flags int32) uint64
	cairoClipExtents                  func(cr uintptr, x1, y1, x2, y2 *float64)

	gdkWaylandWindowGetType    func() uintptr
	gdkWaylandWindowGetSurface func(window uintptr) uintptr
	wlProxyMarshalArray        func(proxy uintptr, opcode uint32, args *[4]uint64)
)

// ConfigureGTK3Window 在 Linux GTK 3 宿主窗口上补全帧时钟刷新率同步与 Wayland 高分屏绘制区域损伤通知
// 仅探测进程内已加载的 GTK 3 动态库；若进程未加载 libgtk-3.so.0 则零副作用直接返回
func ConfigureGTK3Window(nativeHandle uintptr) {
	if nativeHandle == 0 {
		return
	}
	gtk3InitOnce.Do(initGTK3)
	if !gtk3Ready {
		return
	}
	if gTypeCheckInstanceIsA(nativeHandle, gtkWidgetGetType()) == 0 {
		return
	}
	// 跨线程投递到 GTK 主线程前增加 GObject 引用，防止窗口在 idle 执行前销毁
	gObjectRef(nativeHandle)
	if gIdleAdd(cbIdleAttach, nativeHandle) == 0 {
		gObjectUnref(nativeHandle)
	}
}

func initGTK3() {
	const flags = purego.RTLD_NOW | rtldNoLoad
	libGTK, err := purego.Dlopen("libgtk-3.so.0", flags)
	if err != nil || libGTK == 0 {
		return
	}
	libGDK, err := purego.Dlopen("libgdk-3.so.0", flags)
	if err != nil || libGDK == 0 {
		return
	}
	libGLib, err := purego.Dlopen("libglib-2.0.so.0", flags)
	if err != nil || libGLib == 0 {
		return
	}
	libGObject, err := purego.Dlopen("libgobject-2.0.so.0", flags)
	if err != nil || libGObject == 0 {
		return
	}
	libCairo, err := purego.Dlopen("libcairo.so.2", flags)
	if err != nil || libCairo == 0 {
		return
	}

	ok := bindSymbol(libGTK, &gtkWidgetGetType, "gtk_widget_get_type") &&
		bindSymbol(libGTK, &gtkWidgetSetAppPaintable, "gtk_widget_set_app_paintable") &&
		bindSymbol(libGTK, &gtkWidgetGetWindow, "gtk_widget_get_window") &&
		bindSymbol(libGTK, &gtkWidgetGetFrameClock, "gtk_widget_get_frame_clock") &&
		bindSymbol(libGTK, &gtkWidgetGetScaleFactor, "gtk_widget_get_scale_factor") &&
		bindSymbol(libGDK, &gdkWindowGetDisplay, "gdk_window_get_display") &&
		bindSymbol(libGDK, &gdkDisplayGetMonitorAtWindow, "gdk_display_get_monitor_at_window") &&
		bindSymbol(libGDK, &gdkMonitorGetRefreshRate, "gdk_monitor_get_refresh_rate") &&
		bindSymbol(libGDK, &gdkFrameClockGetHistoryStart, "gdk_frame_clock_get_history_start") &&
		bindSymbol(libGDK, &gdkFrameClockGetFrameCounter, "gdk_frame_clock_get_frame_counter") &&
		bindSymbol(libGDK, &gdkFrameClockGetTimings, "gdk_frame_clock_get_timings") &&
		bindSymbol(libGDK, &gdkFrameTimingsGetRefreshInterval, "gdk_frame_timings_get_refresh_interval") &&
		bindSymbol(libGLib, &gIdleAdd, "g_idle_add") &&
		bindSymbol(libGObject, &gTypeCheckInstanceIsA, "g_type_check_instance_is_a") &&
		bindSymbol(libGObject, &gObjectRef, "g_object_ref") &&
		bindSymbol(libGObject, &gObjectUnref, "g_object_unref") &&
		bindSymbol(libGObject, &gSignalConnectData, "g_signal_connect_data") &&
		bindSymbol(libCairo, &cairoClipExtents, "cairo_clip_extents")
	if !ok {
		return
	}

	if libWayland, err := purego.Dlopen("libwayland-client.so.0", flags); err == nil && libWayland != 0 {
		if !bindSymbol(libWayland, &wlProxyMarshalArray, "wl_proxy_marshal_array") ||
			!bindSymbol(libGDK, &gdkWaylandWindowGetType, "gdk_wayland_window_get_type") ||
			!bindSymbol(libGDK, &gdkWaylandWindowGetSurface, "gdk_wayland_window_get_wl_surface") {
			wlProxyMarshalArray = nil
			gdkWaylandWindowGetType = nil
			gdkWaylandWindowGetSurface = nil
		}
	}

	cbIdleAttach = purego.NewCallback(onGTKIdleAttach)
	cbWindowDraw = purego.NewCallback(onGTKWindowDraw)
	gtk3Ready = true
}

func bindSymbol(lib uintptr, fn any, name string) bool {
	sym, err := purego.Dlsym(lib, name)
	if err != nil || sym == 0 {
		return false
	}
	purego.RegisterFunc(fn, sym)
	return true
}

func cstr(s string) *byte {
	b := make([]byte, len(s)+1)
	copy(b, s)
	return &b[0]
}

// onGTKIdleAttach 通过 g_idle_add 在 GTK 主线程单次执行
// 先通过 defer 释放 ConfigureGTK3Window 跨线程投递前持有的 GObject 引用，
// 再标记 app_paintable 以禁用冗余的全窗口背景清除（由不透明 WebKitWebView 覆盖），
// 最后挂载 draw 回调并返回 0（G_SOURCE_REMOVE）移除该一次性 idle 源
func onGTKIdleAttach(win uintptr) int32 {
	if win == 0 {
		return 0
	}
	defer gObjectUnref(win)
	if gTypeCheckInstanceIsA(win, gtkWidgetGetType()) == 0 {
		return 0
	}
	gtkWidgetSetAppPaintable(win, true)
	gSignalConnectData(win, cstr("draw"), cbWindowDraw, 0, 0, 0)
	return 0
}

// onGTKWindowDraw 仅在 GTK 主线程的 draw 信号阶段触发；gdkWin 为借用句柄，禁止跨回调保留或释放
// 返回 0（GDK_EVENT_PROPAGATE）以继续传递绘制事件给子控件 WebKitWebView
func onGTKWindowDraw(win, cr, _ uintptr) int32 {
	if win == 0 {
		return 0
	}
	gdkWin := gtkWidgetGetWindow(win)
	if gdkWin == 0 {
		return 0
	}
	syncWindowFrameTimings(win, gdkWin)
	repairWaylandScaleDamage(win, gdkWin, cr)
	return 0
}

func syncWindowFrameTimings(win, gdkWin uintptr) {
	clock := gtkWidgetGetFrameClock(win)
	if clock == 0 {
		return
	}
	display := gdkWindowGetDisplay(gdkWin)
	if display == 0 {
		return
	}
	monitor := gdkDisplayGetMonitorAtWindow(display, gdkWin)
	if monitor == 0 {
		return
	}
	intervalUs := refreshIntervalMicros(gdkMonitorGetRefreshRate(monitor))
	if intervalUs <= 0 {
		return
	}
	historyStart := gdkFrameClockGetHistoryStart(clock)
	currentCounter := gdkFrameClockGetFrameCounter(clock)
	syncFrameTimingsRing(
		historyStart,
		currentCounter,
		intervalUs,
		func(frame int64) uintptr {
			return gdkFrameClockGetTimings(clock, frame)
		},
		gdkFrameTimingsGetRefreshInterval,
		&frameTimingsOffset,
	)
}

// repairWaylandScaleDamage 仅在 GTK 主线程 draw 回调（cr != 0）且宿主为 Wayland GdkWindow、
// 整数缩放 scale >= 2 时生效，其余后端（如 X11）或缺失 Wayland 符号时跳过
// GTK 3 Wayland 在 HiDPI 下可能仅提交表面缓冲损伤而遗漏逻辑坐标 damage，故按 cairo_clip_extents
// 补发逻辑坐标 wl_surface.damage，使合成器按当前脏区域重绘
func repairWaylandScaleDamage(win, gdkWin, cr uintptr) {
	if cr == 0 || gdkWaylandWindowGetType == nil || gdkWaylandWindowGetSurface == nil || wlProxyMarshalArray == nil {
		return
	}
	if gTypeCheckInstanceIsA(gdkWin, gdkWaylandWindowGetType()) == 0 {
		return
	}
	if gtkWidgetGetScaleFactor(win) < 2 {
		return
	}
	wlSurface := gdkWaylandWindowGetSurface(gdkWin)
	if wlSurface == 0 {
		return
	}
	var x0, y0, x1, y1 float64
	cairoClipExtents(cr, &x0, &y0, &x1, &y1)
	r := image.Rect(int(math.Floor(x0)), int(math.Floor(y0)), int(math.Ceil(x1)), int(math.Ceil(y1)))
	if r.Empty() {
		return
	}
	// wl_argument 为 8 字节联合体，int32 参数位于低 4 字节，需经无符号 32 位零扩展
	arg := func(v int) uint64 { return uint64(uint32(int32(v))) }
	wlProxyMarshalArray(wlSurface, wlSurfaceDamageOpcode, &[4]uint64{arg(r.Min.X), arg(r.Min.Y), arg(r.Dx()), arg(r.Dy())})
}

func refreshIntervalMicros(mhz int32) int64 {
	if mhz <= 0 {
		return 0
	}
	return 1_000_000_000 / int64(mhz)
}

// syncFrameTimingsRing 同步 GdkFrameClock 最近历史窗口（currentCounter-frameTimingsHistoryWindow
// 至 currentCounter 闭区间，最多 17 帧槽位，跳过 nil 项）内的刷新率间隔
// 仅可在 GTK 主线程 draw 回调内调用；getTimings 返回的 C 结构体内存归 GdkFrameClock 所有，
// 仅在当次回调期间有效，offsetState 亦仅在该线程无锁读写：
// 0 表示未探测，>0 表示已通过读回校验锁定的 refresh_interval 偏移，-1 表示 ABI 不匹配并永久禁用写入
// 每个待写槽位写后均通过 readRefresh 读回校验，仅当读回值等于 intervalUs 时保留，否则回滚原值
func syncFrameTimingsRing(
	historyStart, currentCounter int64,
	intervalUs int64,
	getTimings func(frame int64) uintptr,
	readRefresh func(timings uintptr) int64,
	offsetState *int,
) bool {
	if intervalUs <= 0 || getTimings == nil || readRefresh == nil || offsetState == nil {
		return false
	}
	if *offsetState < 0 || currentCounter < historyStart {
		return false
	}
	start := max(historyStart, currentCounter-frameTimingsHistoryWindow)
	if *offsetState == 0 {
		for frame := start; frame <= currentCounter; frame++ {
			t := getTimings(frame)
			if t == 0 || readRefresh(t) != 0 {
				continue
			}
			if !probeRefreshIntervalOffset(t, intervalUs, readRefresh, offsetState) {
				*offsetState = -1
				return false
			}
			break
		}
		if *offsetState <= 0 {
			return false
		}
	}

	off := uintptr(*offsetState)
	synced := false
	for frame := start; frame <= currentCounter; frame++ {
		t := getTimings(frame)
		if t == 0 {
			continue
		}
		cur := readRefresh(t)
		if cur == intervalUs {
			synced = true
			continue
		}
		field := (*int64)(unsafe.Add(*(*unsafe.Pointer)(unsafe.Pointer(&t)), off))
		if cur == 0 || cur == *field {
			prev := *field
			*field = intervalUs
			if readRefresh(t) == intervalUs {
				synced = true
			} else {
				*field = prev
			}
		}
	}
	return synced
}

// probeRefreshIntervalOffset 仅在 readRefresh(timings) == 0 且候选偏移字段当前为 0 的槽位上探测；
// 写入 intervalUs 后立即经 readRefresh 读回校验，命中则锁定 *offsetState 并返回 true，
// 失败则将该字段恢复为 0 后继续尝试下一候选偏移，全部失败时由调用方置 offsetState = -1 永久禁用
func probeRefreshIntervalOffset(timings uintptr, intervalUs int64, readRefresh func(timings uintptr) int64, offsetState *int) bool {
	base := *(*unsafe.Pointer)(unsafe.Pointer(&timings))
	for _, off := range candidateRefreshIntervalOffsets {
		field := (*int64)(unsafe.Add(base, off))
		if *field != 0 {
			continue
		}
		*field = intervalUs
		if readRefresh(timings) == intervalUs {
			*offsetState = int(off)
			return true
		}
		*field = 0
	}
	return false
}
