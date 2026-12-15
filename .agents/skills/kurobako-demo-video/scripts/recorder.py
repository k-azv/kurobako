#!/usr/bin/env python3
"""Kurobako 无头桌面连续录屏、同步字幕与成片校验工具（基于隔离 Mutter ScreenCast + PipeWire）"""

from __future__ import annotations

from contextlib import contextmanager
from dataclasses import dataclass
import json
import os
from pathlib import Path
import signal
import subprocess
import time
from typing import Any


@dataclass(frozen=True)
class CaptionEntry:
    start_s: float
    end_s: float
    text: str


def _format_srt_ts(seconds: float) -> str:
    ms = max(0, int(round(seconds * 1000)))
    hours, rem = divmod(ms, 3_600_000)
    minutes, rem = divmod(rem, 60_000)
    secs, millis = divmod(rem, 1000)
    return f"{hours:02d}:{minutes:02d}:{secs:02d},{millis:03d}"


def write_srt(entries: list[CaptionEntry], path: Path) -> Path:
    """将字幕条目写成标准 UTF-8 SRT 文件"""
    path.parent.mkdir(parents=True, exist_ok=True)
    blocks: list[str] = []
    for idx, entry in enumerate(entries, start=1):
        start_s = max(0.0, entry.start_s)
        end_s = max(start_s + 0.1, entry.end_s)
        blocks.append(f"{idx}\n{_format_srt_ts(start_s)} --> {_format_srt_ts(end_s)}\n{entry.text.strip()}\n")
    path.write_text("\n".join(blocks), encoding="utf-8")
    return path


def _escape_ffmpeg_filter_path(path: Path) -> str:
    raw = str(path.resolve())
    for ch in ("\\", ":", "'", "[", "]", ",", ";"):
        raw = raw.replace(ch, f"\\{ch}")
    return raw


def _stop_pgid(proc: subprocess.Popen[Any], timeout: float = 8.0) -> None:
    if proc.poll() is not None:
        return
    try:
        pgid = os.getpgid(proc.pid)
    except OSError:
        pgid = None
    for sig, wait_s in ((signal.SIGINT, timeout), (signal.SIGTERM, 3.0), (signal.SIGKILL, 2.0)):
        if proc.poll() is not None:
            return
        try:
            os.killpg(pgid, sig) if pgid is not None else proc.send_signal(sig)
        except OSError:
            pass
        try:
            proc.wait(timeout=wait_s)
            return
        except subprocess.TimeoutExpired:
            continue


class DemoRecorder:
    """在隔离无头 Mutter 会话内连续录制恒定帧率桌面视频，并同步记录字幕时间轴"""

    def __init__(
        self,
        env: dict[str, str],
        raw_mp4: Path,
        *,
        fps: int = 30,
        bitrate_kbps: int = 4000,
        cursor_mode: int = 1,
        dbus_timeout_s: int = 10,
    ) -> None:
        address = env.get("DBUS_SESSION_BUS_ADDRESS", "")
        if not address.startswith("unix:path="):
            raise RuntimeError("DemoRecorder requires an isolated unix:path= DBUS_SESSION_BUS_ADDRESS")
        if (host_rt := os.environ.get("XDG_RUNTIME_DIR", "")) and address == f"unix:path={host_rt}/bus":
            raise RuntimeError("refusing to attach DemoRecorder to host session bus")

        self._env = dict(env)
        self.raw_mp4 = Path(raw_mp4)
        self._fps = fps
        self._bitrate_kbps = bitrate_kbps
        self._cursor_mode = cursor_mode
        self._dbus_timeout_s = dbus_timeout_s
        self._bus: Any = None
        self._session: Any = None
        self._gst: subprocess.Popen[Any] | None = None
        self._gst_log_path: Path | None = None
        self._gst_log_file: Any = None
        self._started_at: float | None = None
        self.captions: list[CaptionEntry] = []

    def __enter__(self) -> DemoRecorder:
        self.start()
        return self

    def __exit__(self, _exc_type: Any, _exc: Any, _tb: Any) -> None:
        self.stop()

    def start(self) -> None:
        import dbus
        from dbus.mainloop.glib import DBusGMainLoop
        from gi.repository import GLib

        self.raw_mp4.parent.mkdir(parents=True, exist_ok=True)
        subprocess.run(
            ["gdbus", "wait", "--session", "--timeout", str(self._dbus_timeout_s), "org.gnome.Mutter.ScreenCast"],
            env=self._env,
            check=True,
        )
        self._bus = dbus.bus.BusConnection(self._env["DBUS_SESSION_BUS_ADDRESS"], mainloop=DBusGMainLoop(set_as_default=True))
        dc = dbus.Interface(
            self._bus.get_object("org.gnome.Mutter.DisplayConfig", "/org/gnome/Mutter/DisplayConfig"),
            "org.gnome.Mutter.DisplayConfig",
        )
        connector = str(dc.GetCurrentState(timeout=5)[1][0][0][0])

        sc = dbus.Interface(
            self._bus.get_object("org.gnome.Mutter.ScreenCast", "/org/gnome/Mutter/ScreenCast"),
            "org.gnome.Mutter.ScreenCast",
        )
        sess_path = sc.CreateSession({}, timeout=5)
        self._session = dbus.Interface(
            self._bus.get_object("org.gnome.Mutter.ScreenCast", sess_path),
            "org.gnome.Mutter.ScreenCast.Session",
        )
        stream_path = self._session.RecordMonitor(connector, {"cursor-mode": dbus.UInt32(self._cursor_mode)}, timeout=5)

        node_ids: list[int] = []
        main_loop = GLib.MainLoop()

        def on_added(node_id: int) -> None:
            node_ids.append(int(node_id))
            main_loop.quit()

        self._bus.get_object("org.gnome.Mutter.ScreenCast", stream_path).connect_to_signal(
            "PipeWireStreamAdded", on_added, dbus_interface="org.gnome.Mutter.ScreenCast.Stream"
        )
        GLib.timeout_add(self._dbus_timeout_s * 1000, main_loop.quit)
        self._session.Start(timeout=5)
        main_loop.run()
        if not node_ids:
            self.stop()
            raise RuntimeError("Mutter ScreenCast did not emit PipeWireStreamAdded")

        cmd = [
            "gst-launch-1.0",
            "-e",
            "pipewiresrc",
            f"path={node_ids[0]}",
            "do-timestamp=true",
            "keepalive-time=100",
            "!",
            "videorate",
            "!",
            f"video/x-raw,framerate={self._fps}/1",
            "!",
            "videoconvert",
            "!",
            "video/x-raw,format=I420",
            "!",
            "x264enc",
            "speed-preset=ultrafast",
            "tune=zerolatency",
            f"bitrate={self._bitrate_kbps}",
            "!",
            "mp4mux",
            "!",
            "filesink",
            f"location={self.raw_mp4}",
        ]
        self._gst_log_path = self.raw_mp4.with_suffix(".gst.log")
        self._gst_log_file = self._gst_log_path.open("w", encoding="utf-8")
        self._gst = subprocess.Popen(
            cmd,
            env=self._env,
            stdin=subprocess.DEVNULL,
            stdout=self._gst_log_file,
            stderr=subprocess.STDOUT,
            start_new_session=True,
        )
        self._started_at = time.monotonic()

    def elapsed(self) -> float:
        if self._started_at is None:
            return 0.0
        return max(0.0, time.monotonic() - self._started_at)

    @contextmanager
    def caption(self, text: str, *, lead_in_s: float = 0.0):
        """在上下文执行期间同步记录一条底部字幕的起止时间"""
        start_s = self.elapsed() + lead_in_s
        try:
            yield
        finally:
            self.captions.append(CaptionEntry(start_s=start_s, end_s=self.elapsed(), text=text))

    def add_caption(self, start_s: float, end_s: float, text: str) -> None:
        self.captions.append(CaptionEntry(start_s=start_s, end_s=end_s, text=text))

    def write_srt(self, srt_path: Path) -> Path:
        return write_srt(self.captions, srt_path)

    def stop(self) -> str:
        output = ""
        proc, self._gst = self._gst, None
        if proc is not None:
            _stop_pgid(proc)
        log_file, self._gst_log_file = self._gst_log_file, None
        if log_file is not None:
            try:
                log_file.close()
            except OSError:
                pass
        log_path, self._gst_log_path = self._gst_log_path, None
        if log_path is not None and log_path.exists():
            try:
                output = log_path.read_text(encoding="utf-8", errors="replace")
            except OSError:
                pass
        sess, self._session = self._session, None
        if sess is not None:
            try:
                sess.Stop(timeout=5)
            except Exception:
                pass
        bus, self._bus = self._bus, None
        if bus is not None:
            try:
                bus.close()
            except Exception:
                pass
        return output


def burn_subtitles(
    raw_mp4: Path,
    srt_path: Path,
    final_mp4: Path,
    *,
    margin_v: int = 24,
    font_size: int = 22,
    font_name: str = "Noto Sans CJK SC",
) -> Path:
    """将 SRT 烧录为底部半透明黑底白字中文字幕，输出兼容主流播放器的 H.264 MP4"""
    final_mp4.parent.mkdir(parents=True, exist_ok=True)
    style = (
        f"FontName={font_name},FontSize={font_size},"
        "PrimaryColour=&H00FFFFFF,OutlineColour=&H00000000,"
        f"BackColour=&H90000000,BorderStyle=4,Outline=0,Shadow=0,MarginV={margin_v}"
    )
    vf = f"subtitles={_escape_ffmpeg_filter_path(srt_path)}:force_style='{style}'"
    subprocess.run(
        [
            "ffmpeg",
            "-nostdin",
            "-y",
            "-i",
            str(raw_mp4),
            "-vf",
            vf,
            "-c:v",
            "libx264",
            "-pix_fmt",
            "yuv420p",
            "-movflags",
            "+faststart",
            str(final_mp4),
        ],
        check=True,
        stdin=subprocess.DEVNULL,
        capture_output=True,
        text=True,
    )
    return final_mp4


def probe_video(mp4_path: Path) -> dict[str, Any]:
    """返回成片视频流关键元数据，用于交付前校验"""
    res = subprocess.run(
        [
            "ffprobe",
            "-v",
            "error",
            "-select_streams",
            "v:0",
            "-show_entries",
            "stream=width,height,r_frame_rate,avg_frame_rate,nb_frames,duration",
            "-of",
            "json",
            str(mp4_path),
        ],
        check=True,
        stdin=subprocess.DEVNULL,
        capture_output=True,
        text=True,
    )
    streams = json.loads(res.stdout).get("streams", [])
    if not streams:
        raise RuntimeError(f"no video stream in {mp4_path}")
    return streams[0]


def extract_keyframes(mp4_path: Path, timestamps_s: list[float], out_dir: Path) -> list[Path]:
    """按指定秒数抽取 PNG 验证帧供子代理读图自检"""
    out_dir.mkdir(parents=True, exist_ok=True)
    paths: list[Path] = []
    for idx, ts in enumerate(timestamps_s, start=1):
        target = out_dir / f"check_{idx:02d}_{ts:.1f}s.png"
        subprocess.run(
            ["ffmpeg", "-nostdin", "-y", "-ss", f"{ts:.3f}", "-i", str(mp4_path), "-frames:v", "1", str(target)],
            check=True,
            stdin=subprocess.DEVNULL,
            capture_output=True,
            text=True,
        )
        paths.append(target)
    return paths
