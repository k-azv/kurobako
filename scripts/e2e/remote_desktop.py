"""隔离无头会话的 Mutter RemoteDesktop 可信输入、GSettings 减弱动态配置与边缘像素对比"""

from __future__ import annotations

import json
import os
from pathlib import Path
import struct
import subprocess
import time
from typing import Any
import zlib

from .harness import Automation, capture_window


KEY_ESC, KEY_TAB, KEY_ENTER, KEY_LEFTSHIFT, KEY_SPACE, KEY_LEFT, KEY_RIGHT = 1, 15, 28, 42, 57, 105, 106


def configure_reduced_motion(_temp_path: Path, env: dict[str, str]) -> None:
    """作为 prepare_environment 钩子在隔离总线启动前写入减弱动态效果配置"""
    config_home = Path(env["XDG_CONFIG_HOME"])
    for gtk_dir in ("gtk-3.0", "gtk-4.0"):
        path = config_home / gtk_dir / "settings.ini"
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text("[Settings]\ngtk-enable-animations=false\n")
    env.update({"GSETTINGS_BACKEND": "keyfile", "GIO_USE_VFS": "local"})
    subprocess.run(["gsettings", "set", "org.gnome.desktop.interface", "enable-animations", "false"], env=env, check=True)


class RemoteDesktopSession:
    """隔离无头 mutter 的 org.gnome.Mutter.RemoteDesktop D-Bus 可信键盘注入会话"""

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

    def __enter__(self) -> RemoteDesktopSession:
        return self

    def __exit__(self, _exc_type, _exc, _tb) -> None:
        self.close()

    def press_keycode(self, keycode: int, *, shift: bool = False, hold_s: float = 0.04) -> None:
        import dbus

        if self._closed:
            raise RuntimeError("RemoteDesktopSession is already closed")
        if shift:
            self._session.NotifyKeyboardKeycode(dbus.UInt32(KEY_LEFTSHIFT), True, timeout=5)
        self._session.NotifyKeyboardKeycode(dbus.UInt32(keycode), True, timeout=5)
        time.sleep(hold_s)
        self._session.NotifyKeyboardKeycode(dbus.UInt32(keycode), False, timeout=5)
        if shift:
            self._session.NotifyKeyboardKeycode(dbus.UInt32(KEY_LEFTSHIFT), False, timeout=5)

    def press_tab(self, *, shift: bool = False, hold_s: float = 0.04) -> None:
        self.press_keycode(KEY_TAB, shift=shift, hold_s=hold_s)

    def close(self) -> None:
        if self._closed:
            return
        self._closed = True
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


def tab_roundtrip(automation: Automation, session: RemoteDesktopSession, selector: str, label: str) -> dict[str, Any]:
    """用可信 Tab + Shift+Tab 往返验证目标进入真实 :focus-visible 且事件 isTrusted"""
    if not automation.eval("return document.hasFocus()"):
        session.press_tab()
        time.sleep(0.2)
    focused = automation.eval(
        f"document.querySelectorAll('[data-focus-probe]').forEach(e=>e.removeAttribute('data-focus-probe'));"
        f"const el=document.querySelector({json.dumps(selector)});if(!el)throw new Error('missing focus target '+{json.dumps(selector)});"
        "el.setAttribute('data-focus-probe','target');el.scrollIntoView({block:'nearest',inline:'nearest'});el.focus({preventScroll:true});"
        "if(Array.isArray(window.__focusProbeLog))window.__focusProbeLog.length=0;return {focusVisible:el.matches(':focus-visible'),connected:el.isConnected};"
    )
    assert focused["connected"], (label, focused)
    probe_js = (
        "const a=document.activeElement;return {probe:a instanceof Element?a.dataset.focusProbe??null:null,"
        "tag:a?.tagName??null,focusVisible:a instanceof Element&&a.matches(':focus-visible'),hasFocus:document.hasFocus(),log:window.__focusProbeLog??[]};"
    )
    session.press_tab()
    time.sleep(0.16)
    after_tab = automation.eval(probe_js)
    assert after_tab["probe"] != "target", (label, after_tab)
    session.press_tab(shift=True)
    time.sleep(0.16)
    after_return = automation.eval(probe_js)
    assert after_return["probe"] == "target" and after_return["focusVisible"], (label, after_tab, after_return)
    keydowns = [e for e in after_return["log"] if e["type"] == "keydown" and e.get("code") == "Tab"]
    assert len(keydowns) >= 2 and all(e["trusted"] for e in keydowns), (label, keydowns)
    return after_return


def read_png_rgb(path: Path) -> tuple[int, int, bytes]:
    """零依赖解码非交错 8-bit RGB/RGBA PNG，支持全部 5 种扫描行滤波器"""
    raw = path.read_bytes()
    if raw[:8] != b"\x89PNG\r\n\x1a\n":
        raise ValueError(f"not a PNG file: {path}")
    pos, width, height, depth, ctype, interlace, idat = 8, 0, 0, 0, 0, 0, bytearray()
    while pos + 8 <= len(raw):
        length, kind = struct.unpack(">I4s", raw[pos : pos + 8])
        data, pos = raw[pos + 8 : pos + 8 + length], pos + 12 + length
        if kind == b"IHDR":
            width, height, depth, ctype, _, _, interlace = struct.unpack(">IIBBBBB", data)
        elif kind == b"IDAT":
            idat.extend(data)
        elif kind == b"IEND":
            break
    if depth != 8 or ctype not in (2, 6) or interlace != 0:
        raise ValueError(f"unsupported PNG format in {path}: depth={depth}, color={ctype}, interlace={interlace}")

    bpp = 3 if ctype == 2 else 4
    stride, decompressed = width * bpp, zlib.decompress(bytes(idat))
    rgb, prev, off, out = bytearray(width * height * 3), bytearray(stride), 0, 0
    for _ in range(height):
        flt, row = decompressed[off], bytearray(decompressed[off + 1 : off + 1 + stride])
        off += 1 + stride
        if flt == 1:
            for i in range(bpp, stride):
                row[i] = (row[i] + row[i - bpp]) & 0xFF
        elif flt == 2:
            for i in range(stride):
                row[i] = (row[i] + prev[i]) & 0xFF
        elif flt == 3:
            for i in range(stride):
                row[i] = (row[i] + (((row[i - bpp] if i >= bpp else 0) + prev[i]) >> 1)) & 0xFF
        elif flt == 4:
            for i in range(stride):
                a, b, c = (row[i - bpp] if i >= bpp else 0), prev[i], (prev[i - bpp] if i >= bpp else 0)
                p = a + b - c
                pa, pb, pc = abs(p - a), abs(p - b), abs(p - c)
                row[i] = (row[i] + (a if pa <= pb and pa <= pc else (b if pb <= pc else c))) & 0xFF
        elif flt != 0:
            raise ValueError(f"unsupported PNG filter {flt} in {path}")
        if bpp == 3:
            rgb[out : out + stride] = row
            out += stride
        else:
            for px in range(0, stride, 4):
                rgb[out : out + 3] = row[px : px + 3]
                out += 3
        prev = row
    return width, height, bytes(rgb)


def pixel_rgb(width: int, rgb_bytes: bytes, x: int, y: int) -> tuple[int, int, int]:
    idx = (y * width + x) * 3
    return (rgb_bytes[idx], rgb_bytes[idx + 1], rgb_bytes[idx + 2])


def relative_luminance(rgb: tuple[int, int, int]) -> float:
    return 0.2126 * rgb[0] + 0.7152 * rgb[1] + 0.0722 * rgb[2]


def sample_stage_edge(automation: Automation, path: Path, *, bright: bool, stage_selector: str = "[data-testid=media-viewer-stage]") -> dict[str, Any]:
    """截取媒体查看器舞台边缘像素并校验亮白/暗黑帧上的双层焦点环对比度"""
    stage = automation.eval(
        f"const r=document.querySelector({json.dumps(stage_selector)}).getBoundingClientRect();"
        "return {left:r.left,top:r.top,width:r.width,height:r.height,innerWidth:window.innerWidth,innerHeight:window.innerHeight};"
    )
    capture_window(automation, path)
    w, h, rgb_bytes = read_png_rgb(path)
    sx, sy = w / stage["innerWidth"], h / stage["innerHeight"]
    x, y0 = max(0, min(w - 1, int((stage["left"] + stage["width"] / 2) * sx))), int(stage["top"] * sy)
    below_y = max(0, min(h - 1, int((stage["top"] + stage["height"] + 4) * sy)))
    pixels = {
        "backdrop": pixel_rgb(w, rgb_bytes, x, min(h - 1, y0 + 1)),
        "ring": pixel_rgb(w, rgb_bytes, x, min(h - 1, y0 + 3)),
        "media": pixel_rgb(w, rgb_bytes, x, min(h - 1, y0 + 12)),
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
