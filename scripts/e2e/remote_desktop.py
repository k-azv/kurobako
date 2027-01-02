"""隔离无头会话的 Mutter RemoteDesktop 可信输入与边缘像素对比"""

from __future__ import annotations

import json
import os
from pathlib import Path
import subprocess
import time
from typing import Any

from .harness import Automation, capture_window, wait_until
from .media_fixtures import decode_png_rgba


KEY_ESC, KEY_TAB, KEY_ENTER, KEY_LEFTSHIFT, KEY_LEFTCTRL, KEY_SPACE, KEY_LEFT, KEY_RIGHT = 1, 15, 28, 42, 29, 57, 105, 106
KEY_A, KEY_C, KEY_F, KEY_F10, KEY_H, KEY_O, KEY_R, KEY_T, KEY_U, KEY_V, KEY_Y, KEY_Z = 30, 46, 33, 68, 35, 24, 19, 20, 22, 47, 21, 44
BTN_LEFT, BTN_RIGHT = 0x110, 0x111

_POINTER_STATE_JS = (
    "const p=window.__pointerProbe;"
    "return {seq:p?p.seq:0,pos:p&&p.pos?{x:p.pos.x,y:p.pos.y}:null,innerWidth:innerWidth,innerHeight:innerHeight};"
)


class RemoteDesktopSession:
    """隔离无头 mutter 的 org.gnome.Mutter.RemoteDesktop D-Bus 可信键盘与虚拟指针注入会话"""

    SERVICE, OBJECT_PATH = "org.gnome.Mutter.RemoteDesktop", "/org/gnome/Mutter/RemoteDesktop"

    def __init__(self, env: dict[str, str], *, timeout: int = 10):
        address = env.get("DBUS_SESSION_BUS_ADDRESS", "")
        if not address.startswith("unix:path="):
            raise RuntimeError("RemoteDesktopSession requires an isolated unix:path= DBUS_SESSION_BUS_ADDRESS")
        if (host_rt := os.environ.get("XDG_RUNTIME_DIR", "")) and address == f"unix:path={host_rt}/bus":
            raise RuntimeError("refusing to attach RemoteDesktopSession to host session bus")

        import dbus

        subprocess.run(["gdbus", "wait", "--session", "--timeout", str(timeout), self.SERVICE], env=env, check=True)
        self._bus = dbus.bus.BusConnection(address)
        remote = dbus.Interface(self._bus.get_object(self.SERVICE, self.OBJECT_PATH), self.SERVICE)
        self._session = dbus.Interface(self._bus.get_object(self.SERVICE, remote.CreateSession(timeout=5)), f"{self.SERVICE}.Session")
        self._session.Start(timeout=5)
        self._closed = False
        # 相对位移注入以合成器光标为唯一真相源；视口原点在首次 move/calibrate 时实测解出
        self._screen_pos: tuple[float, float] | None = None
        self._viewport_origin: tuple[float, float] | None = None
        # 仅保留尚未确认成功向 Mutter 释放的按键，供 close() 兜底重试
        self._pressed_buttons: set[int] = set()

    def __enter__(self) -> RemoteDesktopSession:
        return self

    def __exit__(self, _exc_type, _exc, _tb) -> None:
        self.close()

    def press_keycode(self, keycode: int, *, shift: bool = False, ctrl: bool = False, hold_s: float = 0.04) -> None:
        import dbus

        if self._closed:
            raise RuntimeError("RemoteDesktopSession is already closed")
        if ctrl:
            self._session.NotifyKeyboardKeycode(dbus.UInt32(KEY_LEFTCTRL), True, timeout=5)
        if shift:
            self._session.NotifyKeyboardKeycode(dbus.UInt32(KEY_LEFTSHIFT), True, timeout=5)
        self._session.NotifyKeyboardKeycode(dbus.UInt32(keycode), True, timeout=5)
        time.sleep(hold_s)
        self._session.NotifyKeyboardKeycode(dbus.UInt32(keycode), False, timeout=5)
        if shift:
            self._session.NotifyKeyboardKeycode(dbus.UInt32(KEY_LEFTSHIFT), False, timeout=5)
        if ctrl:
            self._session.NotifyKeyboardKeycode(dbus.UInt32(KEY_LEFTCTRL), False, timeout=5)

    def press_tab(self, *, shift: bool = False, hold_s: float = 0.04) -> None:
        self.press_keycode(KEY_TAB, shift=shift, hold_s=hold_s)

    def ensure_focus(self, automation: Automation, *, timeout: float = 5.0) -> None:
        """确保应用窗口持有键盘焦点；已获焦时零开销快返"""
        if automation.eval("return document.hasFocus();"):
            return
        deadline = time.monotonic() + timeout
        for attempt in range(3):
            self.press_tab()
            remaining = deadline - time.monotonic()
            if remaining <= 0:
                break
            attempt_deadline = min(deadline, time.monotonic() + max(0.25, remaining / (3 - attempt)))
            try:
                wait_until(
                    lambda: bool(automation.eval("return document.hasFocus();", deadline=attempt_deadline)),
                    "document focus",
                    deadline=attempt_deadline,
                    interval=0.04,
                )
                return
            except AssertionError:
                if time.monotonic() >= deadline:
                    break
        diag = automation.eval(
            "const a=document.activeElement;"
            "return {hasFocus:document.hasFocus(),visibilityState:document.visibilityState,"
            "activeElement:a?(a.tagName+(a.dataset?.testid?`[data-testid=${a.dataset.testid}]`:'')):null};"
        )
        raise AssertionError(f"timed out waiting for document focus after Tab attempts: {diag}")

    def _notify_motion_relative(self, dx: float, dy: float) -> None:
        import dbus

        if self._closed:
            raise RuntimeError("RemoteDesktopSession is already closed")
        self._session.NotifyPointerMotionRelative(dbus.Double(dx), dbus.Double(dy), timeout=5)

    def _pointer_state(self, automation: Automation, deadline: float | None = None) -> dict[str, Any]:
        return automation.eval(_POINTER_STATE_JS, deadline=deadline)

    def _await_pointer(
        self, automation: Automation, client_x: float, client_y: float, prev_seq: int, timeout: float
    ) -> dict[str, float]:
        deadline = time.monotonic() + timeout

        def reached() -> dict[str, float] | None:
            state = self._pointer_state(automation, deadline)
            pos = state["pos"]
            if state["seq"] > prev_seq and pos and abs(pos["x"] - client_x) <= 1.5 and abs(pos["y"] - client_y) <= 1.5:
                return {"x": float(pos["x"]), "y": float(pos["y"])}
            return None

        return wait_until(reached, f"trusted pointermove to ({client_x}, {client_y})", deadline=deadline, interval=0.03)

    def calibrate_pointer(
        self, automation: Automation, *, probe_screen: tuple[float, float] = (720.0, 500.0), timeout: float = 5.0
    ) -> tuple[float, float]:
        """把合成器光标钳位到屏幕原点后再移到探测点，由页面收到的 client 坐标反解视口原点"""
        install_pointer_probe(automation)
        prev_seq = int(self._pointer_state(automation)["seq"])
        self._notify_motion_relative(-4096.0, -4096.0)
        time.sleep(0.08)
        self._notify_motion_relative(probe_screen[0], probe_screen[1])
        deadline = time.monotonic() + timeout

        def calibrated() -> dict[str, Any] | None:
            current = self._pointer_state(automation, deadline)
            return current if current["seq"] > prev_seq and current["pos"] else None

        state = wait_until(calibrated, "pointer calibration", deadline=deadline, interval=0.02)
        # 钳位与探测分两次派发，等待探针位置在最后一条 pointermove 上落定
        time.sleep(0.06)
        pos = self._pointer_state(automation)["pos"] or state["pos"]
        got_x, got_y = float(pos["x"]), float(pos["y"])
        self._viewport_origin = (probe_screen[0] - got_x, probe_screen[1] - got_y)
        self._screen_pos = probe_screen
        return self._viewport_origin

    def _move_pointer_blind(self, client_x: float, client_y: float) -> None:
        # 原生 popup grab 期间页面收不到 pointermove，要求已有视口校准并按相对位移盲移
        if self._viewport_origin is None or self._screen_pos is None:
            raise RuntimeError("blind pointer move requires a calibrated pointer")
        target = (self._viewport_origin[0] + client_x, self._viewport_origin[1] + client_y)
        self._notify_motion_relative(target[0] - self._screen_pos[0], target[1] - self._screen_pos[1])
        self._screen_pos = target

    def move_pointer(self, automation: Automation, client_x: float, client_y: float, *, timeout: float = 5.0) -> None:
        state = self._pointer_state(automation)
        width, height = float(state["innerWidth"]), float(state["innerHeight"])
        if not (0.0 <= client_x < width and 0.0 <= client_y < height):
            raise AssertionError(f"pointer target ({client_x}, {client_y}) outside viewport {width}x{height}")

        # 最多尝试两轮：首轮直接按当前原点移动；若验证超时或坐标漂移（如窗口重排），
        # 第二轮先调用 calibrate_pointer 重新钳位并重置 _screen_pos 与 _viewport_origin 后重试
        for attempt in (0, 1):
            if attempt or self._viewport_origin is None or self._screen_pos is None:
                self.calibrate_pointer(automation, timeout=timeout)
                state = self._pointer_state(automation)
            origin, screen_point = self._viewport_origin, self._screen_pos
            assert origin is not None and screen_point is not None
            target = (origin[0] + client_x, origin[1] + client_y)
            try:
                if abs(target[0] - screen_point[0]) <= 0.5 and abs(target[1] - screen_point[1]) <= 0.5:
                    # 零位移不会产生新的 pointermove；先向视口内侧偏移 1px 并等待送达，再移回目标点
                    nudge = 1.0 if client_x + 1.0 < width else -1.0
                    nudge_seq = int(state["seq"])
                    self._notify_motion_relative(nudge, 0.0)
                    self._screen_pos = (screen_point[0] + nudge, screen_point[1])
                    nudge_deadline = time.monotonic() + min(timeout, 1.5)
                    wait_until(
                        lambda: self._pointer_state(automation, nudge_deadline)["seq"] > nudge_seq,
                        "trusted pointermove after zero-delta nudge",
                        deadline=nudge_deadline,
                        interval=0.03,
                    )
                    state = self._pointer_state(automation)
                    screen_point = self._screen_pos
                prev_seq = int(state["seq"])
                self._notify_motion_relative(target[0] - screen_point[0], target[1] - screen_point[1])
                self._screen_pos = target
                self._await_pointer(automation, client_x, client_y, prev_seq, timeout)
                return
            except AssertionError:
                if attempt:
                    raise
        raise AssertionError("pointer move retry exhausted")

    def key_down(self, keycode: int) -> None:
        import dbus

        if self._closed:
            raise RuntimeError("RemoteDesktopSession is already closed")
        self._session.NotifyKeyboardKeycode(dbus.UInt32(keycode), True, timeout=5)

    def key_up(self, keycode: int) -> None:
        import dbus

        if self._closed:
            raise RuntimeError("RemoteDesktopSession is already closed")
        self._session.NotifyKeyboardKeycode(dbus.UInt32(keycode), False, timeout=5)

    def _release_pointer_button(self, button: int, *, swallow_errors: bool = False) -> None:
        import dbus

        try:
            self._session.NotifyPointerButton(dbus.Int32(button), False, timeout=5)
        except Exception:
            if not swallow_errors:
                raise
            return
        self._pressed_buttons.discard(button)

    def pointer_down(self, button: int = BTN_LEFT, *, hold_s: float = 0.04) -> None:
        import dbus

        if self._closed:
            raise RuntimeError("RemoteDesktopSession is already closed")
        self._pressed_buttons.add(button)
        try:
            self._session.NotifyPointerButton(dbus.Int32(button), True, timeout=5)
            time.sleep(hold_s)
        except Exception:
            self._pressed_buttons.discard(button)
            raise

    def pointer_up(self, button: int = BTN_LEFT) -> None:
        self._release_pointer_button(button)

    def press_pointer_button(self, button: int = BTN_LEFT, *, hold_s: float = 0.04) -> None:
        self.pointer_down(button, hold_s=hold_s)
        self.pointer_up(button)

    def drag_pointer(
        self,
        automation: Automation,
        start: tuple[float, float],
        end: tuple[float, float],
        *,
        button: int = BTN_LEFT,
        steps: int = 8,
        settle_s: float = 0.02,
    ) -> None:
        """以可信 evdev 指针按下并分步移动，供真实命中测试、框选与连线拖拽使用"""
        self.move_pointer(automation, start[0], start[1])
        self.pointer_down(button)
        try:
            for step in range(1, steps + 1):
                fraction = step / steps
                self.move_pointer(
                    automation,
                    start[0] + (end[0] - start[0]) * fraction,
                    start[1] + (end[1] - start[1]) * fraction,
                )
                time.sleep(settle_s)
            time.sleep(0.08)
        finally:
            self.pointer_up(button)

    def click_point(
        self,
        automation: Automation,
        client_x: float,
        client_y: float,
        *,
        button: int = BTN_LEFT,
        hold_s: float = 0.04,
    ) -> None:
        self.move_pointer(automation, client_x, client_y)
        self.press_pointer_button(button, hold_s=hold_s)

    def click_selector(
        self,
        automation: Automation,
        selector: str,
        *,
        button: int = BTN_LEFT,
        x_fraction: float = 0.5,
        y_fraction: float = 0.5,
    ) -> tuple[float, float]:
        point = automation.eval(
            f"const el=document.querySelector({json.dumps(selector)});if(!el)throw new Error('missing '+{json.dumps(selector)});"
            f"const r=el.getBoundingClientRect(),x=r.left+r.width*{float(x_fraction)},y=r.top+r.height*{float(y_fraction)};"
            f"const hit=document.elementFromPoint(x,y);if(!hit||!hit.closest({json.dumps(selector)}))"
            f"throw new Error('click target obscured for '+{json.dumps(selector)});"
            "return {x,y};"
        )
        self.click_point(automation, point["x"], point["y"], button=button)
        return (float(point["x"]), float(point["y"]))

    def dismiss_native_popup(self, automation: Automation, safe_point: tuple[float, float]) -> dict[str, Any]:
        """空白点第一次左键由原生 popup grab 消费，同点第二次左键证明 grab 已释放且页面完整收到点击"""
        clear_pointer_log(automation)
        self._move_pointer_blind(safe_point[0], safe_point[1])
        self.press_pointer_button(BTN_LEFT)
        time.sleep(0.15)
        first = read_pointer_log(automation)
        clear_pointer_log(automation)
        self.click_point(automation, safe_point[0], safe_point[1], button=BTN_LEFT)
        wait_until(
            lambda: any(e["type"] == "click" and e["trusted"] for e in read_pointer_log(automation)),
            "trusted click after native popup dismissal",
            timeout=5.0,
            interval=0.03,
        )
        second = read_pointer_log(automation)
        return {"first": first, "second": second}

    def close(self) -> None:
        if self._closed:
            return
        self._closed = True
        for button in sorted(self._pressed_buttons):
            self._release_pointer_button(button, swallow_errors=True)
        for fn in (lambda: self._session.Stop(timeout=5), self._bus.close):
            try:
                fn()
            except Exception:
                pass


def install_focus_probe(automation: Automation) -> None:
    automation.eval(
        "window.__focusProbeLog=[];"
        "for(const t of ['keydown','keyup','keypress'])window.addEventListener(t,e=>window.__focusProbeLog.push({type:t,key:e.key,code:e.code,keyCode:e.keyCode,trusted:e.isTrusted,shift:e.shiftKey}),true);"
        "window.addEventListener('focusin',e=>{const el=e.target;window.__focusProbeLog.push({type:'focusin',trusted:e.isTrusted,probe:el instanceof Element?el.dataset.focusProbe??null:null});},true);return true;"
    )


def install_pointer_probe(automation: Automation) -> None:
    """在 window 捕获阶段记录可信指针轨迹；离散事件保留 Event 引用，派发结束后再读取最终 defaultPrevented"""
    automation.eval(
        "if(window.__pointerProbe)return true;"
        "const p=window.__pointerProbe={seq:0,pos:null,events:[]};"
        "for(const t of ['pointermove','pointerdown','pointerup','mousedown','mouseup','click','contextmenu'])"
        "window.addEventListener(t,e=>{"
        "if(t==='pointermove'){if(e.isTrusted){p.seq+=1;p.pos={x:e.clientX,y:e.clientY,seq:p.seq};}return;}"
        "const el=e.target instanceof Element?e.target:null;"
        "p.events.push({type:t,event:e,trusted:e.isTrusted,button:e.button,x:e.clientX,y:e.clientY,"
        "target:el?(el.closest('[data-testid]')?.getAttribute('data-testid')??el.tagName):null});"
        "},true);return true;"
    )


def clear_pointer_log(automation: Automation) -> None:
    automation.eval("const p=window.__pointerProbe;if(p)p.events.length=0;return true;")


def read_pointer_log(automation: Automation) -> list[dict[str, Any]]:
    """读取离散指针事件日志，defaultPrevented 在派发结束后实时求值，避免捕获阶段的假阴性"""
    return automation.eval(
        "const p=window.__pointerProbe;if(!p)return [];"
        "return p.events.map(e=>({type:e.type,trusted:e.trusted,button:e.button,x:e.x,y:e.y,"
        "target:e.target,prevented:e.event.defaultPrevented}));"
    )


CLICK_SEQUENCE = ("pointerdown", "pointerup", "click")


def trusted_events(
    events: list[dict[str, Any]],
    event_type: str,
    button: int,
    *,
    prevented: bool | None = None,
    point: tuple[float, float] | None = None,
) -> list[dict[str, Any]]:
    return [
        e
        for e in events
        if e["trusted"]
        and e["type"] == event_type
        and e["button"] == button
        and (prevented is None or e["prevented"] is prevented)
        and (point is None or (abs(e["x"] - point[0]) <= 1.5 and abs(e["y"] - point[1]) <= 1.5))
    ]


def wait_pointer_event(
    automation: Automation,
    event_type: str,
    label: str,
    *,
    button: int | None = None,
    point: tuple[float, float] | None = None,
    timeout: float = 5.0,
) -> list[dict[str, Any]]:
    def arrived() -> list[dict[str, Any]] | None:
        log = read_pointer_log(automation)
        if any(
            e["trusted"]
            and e["type"] == event_type
            and (button is None or e["button"] == button)
            and (point is None or (abs(e["x"] - point[0]) <= 1.5 and abs(e["y"] - point[1]) <= 1.5))
            for e in log
        ):
            return log
        return None

    try:
        return wait_until(arrived, label, timeout=timeout, interval=0.03)
    except AssertionError as cause:
        try:
            recent = read_pointer_log(automation)[-10:]
            diag = automation.eval(
                "return {hasFocus:document.hasFocus(),"
                "menuPopup:Boolean(document.querySelector('.ui-menu-popup')),"
                "baseUiInert:Boolean(document.querySelector('[data-base-ui-inert]'))};"
            )
            detail = f"; recent={recent}; diag={diag}"
        except Exception as diag_err:
            detail = f"; diag_error={diag_err}"
        raise AssertionError(f"{cause}{detail}") from cause


def assert_native_popup_dismissed(
    rd: RemoteDesktopSession, automation: Automation, safe: tuple[float, float]
) -> None:
    """空白点第一次左键按下由原生 popup grab 消费，同点第二次左键证明 grab 已释放且页面完整收到点击"""
    dismissed = rd.dismiss_native_popup(automation, safe)
    # Ubuntu 24.04 的 GTK3/Mutter 46 在 pointerdown 释放原生菜单 grab 后可能把松手 pointerup/click 透传给底层窗口，
    # 此处断言 pointerdown 必被拦截（证明原生菜单确曾打开并抢占指针），第二次点击完整收到三连事件
    assert not [e for e in dismissed["first"] if e["trusted"] and e["type"] == "pointerdown"], dismissed["first"]
    for event_type in CLICK_SEQUENCE:
        assert trusted_events(dismissed["second"], event_type, 0, point=safe), (event_type, dismissed["second"])


def tab_roundtrip(automation: Automation, session: RemoteDesktopSession, selector: str, label: str) -> dict[str, Any]:
    """用可信 Tab + Shift+Tab 往返验证目标回焦并进入键盘输入模态，事件 isTrusted"""
    session.ensure_focus(automation)
    focused = automation.eval(
        f"document.querySelectorAll('[data-focus-probe]').forEach(e=>e.removeAttribute('data-focus-probe'));"
        f"const el=document.querySelector({json.dumps(selector)});if(!el)throw new Error('missing focus target '+{json.dumps(selector)});"
        "el.setAttribute('data-focus-probe','target');el.scrollIntoView({block:'nearest',inline:'nearest'});el.focus({preventScroll:true});"
        "if(Array.isArray(window.__focusProbeLog))window.__focusProbeLog.length=0;return {focusVisible:el.matches(':focus-visible'),connected:el.isConnected};"
    )
    assert focused["connected"], (label, focused)
    probe_js = (
        "const a=document.activeElement;return {probe:a instanceof Element?a.dataset.focusProbe??null:null,"
        "tag:a?.tagName??null,focusVisible:a instanceof Element&&a.matches(':focus-visible'),hasFocus:document.hasFocus(),"
        "modality:document.documentElement.dataset.focusModality??null,log:window.__focusProbeLog??[]};"
    )
    session.press_tab()
    after_tab = wait_until(
        lambda: s if (s := automation.eval(probe_js))["probe"] != "target" else None,
        f"{label} Tab leaves target",
        timeout=5.0,
        interval=0.03,
    )
    assert after_tab["probe"] != "target", (label, after_tab)
    session.press_tab(shift=True)
    after_return = wait_until(
        lambda: s if (s := automation.eval(probe_js))["probe"] == "target" else None,
        f"{label} Shift+Tab returns to target",
        timeout=5.0,
        interval=0.03,
    )
    assert after_return["probe"] == "target" and after_return["modality"] == "keyboard", (label, after_tab, after_return)
    keydowns = [e for e in after_return["log"] if e["type"] == "keydown" and e.get("code") == "Tab"]
    assert len(keydowns) >= 2 and all(e["trusted"] for e in keydowns), (label, keydowns)
    return after_return


def read_png_rgb(path: Path) -> tuple[int, int, bytes]:
    """复用 media_fixtures 解码非交错 8-bit RGB/RGBA PNG 并剥离 Alpha 通道"""
    width, height, rgba = decode_png_rgba(path.read_bytes())
    rgb = bytearray(width * height * 3)
    rgb[0::3] = rgba[0::4]
    rgb[1::3] = rgba[1::4]
    rgb[2::3] = rgba[2::4]
    return width, height, bytes(rgb)


def read_png_rgba(path: Path) -> tuple[int, int, bytes]:
    """复用 media_fixtures 解码非交错 8-bit RGB/RGBA PNG 并返回 RGBA 字节序列"""
    return decode_png_rgba(path.read_bytes())


def pixel_rgb(width: int, rgb_bytes: bytes, x: int, y: int) -> tuple[int, int, int]:
    idx = (y * width + x) * 3
    return (rgb_bytes[idx], rgb_bytes[idx + 1], rgb_bytes[idx + 2])


def relative_luminance(rgb: tuple[int, int, int]) -> float:
    return 0.2126 * rgb[0] + 0.7152 * rgb[1] + 0.0722 * rgb[2]


def sample_stage_edge(automation: Automation, path: Path, *, bright: bool, stage_selector: str = "[data-testid=media-viewer-stage]") -> dict[str, Any]:
    """截取媒体查看器舞台边缘像素并校验亮白/暗黑帧上的双层焦点环对比度"""
    stage = automation.eval(
        f"const st=document.querySelector({json.dumps(stage_selector)});"
        "const r=st.getBoundingClientRect(),img=st.querySelector('img')?.getBoundingClientRect()??null;"
        "return {left:r.left,top:r.top,width:r.width,height:r.height,"
        "imgTop:img?img.top:null,imgHeight:img?img.height:null,"
        "innerWidth:window.innerWidth,innerHeight:window.innerHeight};"
    )
    capture_window(automation, path)
    w, h, rgb_bytes = read_png_rgb(path)
    sx, sy = w / stage["innerWidth"], h / stage["innerHeight"]
    x, y0 = max(0, min(w - 1, int((stage["left"] + stage["width"] / 2) * sx))), int(stage["top"] * sy)
    # ZoomableImageStage 默认保留 32px 画布内边距，media 采样须落在真实渲染的 <img> 内部
    if stage["imgTop"] is not None and stage["imgHeight"] and stage["imgHeight"] > 20:
        media_y = max(0, min(h - 1, int((stage["imgTop"] + min(18.0, stage["imgHeight"] / 2.0)) * sy)))
    else:
        media_y = min(h - 1, y0 + 18)
    below_y = max(0, min(h - 1, int((stage["top"] + stage["height"] + 4) * sy)))
    pixels = {
        "backdrop": pixel_rgb(w, rgb_bytes, x, min(h - 1, y0 + 1)),
        "ring": pixel_rgb(w, rgb_bytes, x, min(h - 1, y0 + 3)),
        "media": pixel_rgb(w, rgb_bytes, x, media_y),
        "below": pixel_rgb(w, rgb_bytes, x, below_y),
    }
    lum = {k: relative_luminance(v) for k, v in pixels.items()}
    if bright:
        assert lum["media"] > 200 and lum["backdrop"] < 80, (path.name, pixels, lum)
    else:
        assert lum["media"] < 80, (path.name, pixels, lum)
    assert lum["ring"] > 200, (path.name, pixels, lum)
    below = pixels["below"]
    assert not (below[2] > 120 and below[2] > below[0] + 40), (path.name, "native blue focus ring leaked", pixels)
    return {"pixels": pixels, "luminance": lum, "screenshot": str(path)}
