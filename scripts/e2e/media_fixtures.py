"""桌面 E2E 共享媒体夹具生成与逐字节导出校验"""

from __future__ import annotations

import hashlib
import io
import math
from pathlib import Path
import shutil
import struct
import subprocess
import time
import wave
import zlib


def color_for_seed(seed: str, offset: int = 0) -> tuple[int, int, int]:
    """根据种子字符串生成稳定且可区分的 RGB 颜色"""
    digest = hashlib.sha256(seed.encode()).digest()
    return tuple(
        48 + (digest[(offset + i) % len(digest)] + digest[i]) % 176 for i in range(3)
    )  # type: ignore[return-value]


def make_png(width: int, height: int, color: tuple[int, int, int] = (77, 126, 168)) -> bytes:
    """生成最小合法 8-bit RGB PNG 字节流"""
    if width <= 0 or height <= 0:
        raise ValueError(f"invalid PNG dimensions: {width}x{height}")
    rgb = bytes(int(ch) & 0xFF for ch in color)
    if len(rgb) != 3:
        raise ValueError(f"PNG color must have 3 channels, got {color!r}")

    def chunk(kind: bytes, data: bytes) -> bytes:
        crc = zlib.crc32(kind + data) & 0xFFFFFFFF
        return struct.pack(">I", len(data)) + kind + data + struct.pack(">I", crc)

    row = b"\x00" + rgb * width
    return (
        b"\x89PNG\r\n\x1a\n"
        + chunk(b"IHDR", struct.pack(">IIBBBBB", width, height, 8, 2, 0, 0, 0))
        + chunk(b"IDAT", zlib.compress(row * height, 9))
        + chunk(b"IEND", b"")
    )


def write_png(
    path: Path, width: int, height: int, color: tuple[int, int, int] = (77, 126, 168)
) -> Path:
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_bytes(make_png(width, height, color))
    return path


def make_wav(
    frequency: float = 440.0,
    duration_ms: int = 700,
    *,
    sample_rate: int = 8000,
    amplitude: int = 11000,
    signature: str | None = None,
) -> bytes:
    """生成可解码 16-bit 单声道 PCM WAV；传入 signature 时按签名派生频率与时长以区分版本"""
    if signature is not None:
        digest = hashlib.sha256(signature.encode()).digest()
        frequency = 320.0 + int.from_bytes(digest[:2], "big") % 620
        duration_ms = 360 + int.from_bytes(digest[2:4], "big") % 360

    frames = max(1, int(sample_rate * duration_ms / 1000))
    buf = io.BytesIO()
    with wave.open(buf, "wb") as out:
        out.setnchannels(1)
        out.setsampwidth(2)
        out.setframerate(sample_rate)
        samples = bytearray(frames * 2)
        step = 2.0 * math.pi * frequency / sample_rate
        for idx in range(frames):
            val = int(amplitude * (math.sin(step * idx) + 0.35 * math.sin(2.0 * step * idx)))
            struct.pack_into("<h", samples, idx * 2, max(-32768, min(32767, val)))
        out.writeframes(bytes(samples))
    return buf.getvalue()


def write_wav(
    path: Path,
    frequency: float = 440.0,
    duration_ms: int = 700,
    *,
    sample_rate: int = 8000,
    signature: str | None = None,
) -> Path:
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_bytes(make_wav(frequency, duration_ms, sample_rate=sample_rate, signature=signature))
    return path


def make_mp4(
    path: Path,
    *,
    width: int = 320,
    height: int = 180,
    fps: int = 12,
    duration: float = 1.5,
    color: str = "0x4d7ea8",
    codec: str = "libx264",
) -> bytes:
    """使用系统 ffmpeg 生成可解码小型视频样本并返回原始字节"""
    ffmpeg = shutil.which("ffmpeg")
    if not ffmpeg:
        raise RuntimeError("video E2E fixtures require ffmpeg")
    path.parent.mkdir(parents=True, exist_ok=True)
    cmd = [
        ffmpeg, "-y", "-nostdin", "-v", "error",
        "-f", "lavfi", "-i", f"color=c={color}:s={width}x{height}:r={fps}",
        "-t", str(duration), "-pix_fmt", "yuv420p", "-c:v", codec,
    ]
    if path.suffix.lower() == ".mp4":
        cmd.extend(["-movflags", "+faststart"])
    cmd.append(str(path))
    subprocess.run(cmd, check=True, stdin=subprocess.DEVNULL, capture_output=True)
    return path.read_bytes()


def sha256_hex(data: bytes | Path) -> str:
    return hashlib.sha256(data.read_bytes() if isinstance(data, Path) else data).hexdigest()


def assert_export_matches(path: Path, expected: bytes | Path) -> None:
    want = expected.read_bytes() if isinstance(expected, Path) else expected
    if not path.is_file():
        raise AssertionError(f"exported file does not exist: {path}")
    got = path.read_bytes()
    if got != want:
        raise AssertionError(
            f"exported bytes mismatch at {path}: "
            f"got {len(got)}B ({sha256_hex(got)[:12]}), want {len(want)}B ({sha256_hex(want)[:12]})"
        )


def wait_export_bytes(path: Path, expected: bytes | Path, *, timeout: float = 10.0) -> Path:
    want = expected.read_bytes() if isinstance(expected, Path) else expected
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        if path.is_file() and path.read_bytes() == want:
            return path
        time.sleep(0.05)
    assert_export_matches(path, want)
    return path
