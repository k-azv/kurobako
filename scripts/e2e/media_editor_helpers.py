"""音视频编辑桌面 E2E 共享无下划线辅助函数（供 video_*_flow、audio_fade_flow 与 video_editing 套件复用）"""

from __future__ import annotations

from functools import lru_cache
import hashlib
import json
import os
from pathlib import Path
import re
import shutil
import subprocess
import tempfile
import time
from typing import Any
import uuid

from e2e import db, dom
from e2e.harness import Automation, wait_until
from e2e.i18n_checks import assert_layout_clean, assert_no_cjk
from e2e.remote_desktop import KEY_ESC, RemoteDesktopSession

RUNNING_PROGRESS_ZH_RE = re.compile(r"^生成中 · \d+%$")
RUNNING_PROGRESS_EN_RE = re.compile(r"^Generating · \d+%$")
MEDIA_CACHE_ROOT = Path(tempfile.gettempdir()) / "kb-e2e-media-cache"
MEDIA_CACHE_SCHEMA_VERSION = 1

PALETTE: dict[str, tuple[int, int, int]] = {
    "red": (224, 48, 48),
    "green": (32, 208, 80),
    "blue": (32, 96, 224),
    "yellow": (232, 216, 32),
    "cyan": (32, 208, 224),
    "magenta": (216, 48, 208),
}


def list_project_tasks(automation: Automation, project_id: str) -> list[dict[str, Any]]:
    return dom.mygo_call(automation, "Generation.GetProjectTasksSnapshot", project_id, 50)["list_tasks"]


def list_cloud_tasks(automation: Automation, project_id: str) -> list[dict[str, Any]]:
    return [task for task in list_project_tasks(automation, project_id) if task.get("driver_kind") == "cloud"]


def lookup_node_asset_disk_info(db_path: Path, media_root: Path, node_id: str) -> dict[str, Any]:
    rows = db.query_readonly(
        db_path,
        """
        SELECT n.id AS node_id, n.name AS node_name, n.current_asset_id,
               pa.name AS asset_name, pa.blob_id, pa.kind AS asset_kind,
               b.relative_path, b.mime_type, b.width, b.height,
               ad.operation, ad.params_json,
               adi.input_asset_id, adi.kind AS input_kind, adi.role AS input_role
        FROM nodes n
        JOIN project_assets pa ON pa.id = n.current_asset_id
        JOIN blobs b ON b.id = pa.blob_id
        LEFT JOIN asset_derivations ad ON ad.asset_id = pa.id
        LEFT JOIN asset_derivation_inputs adi ON adi.output_asset_id = pa.id AND adi.slot_index = 0
        WHERE n.id = ?
        """,
        (node_id,),
    )
    assert len(rows) == 1, (node_id, rows)
    row = dict(rows[0])
    row["disk_path"] = media_root / row["relative_path"]
    return row


def lookup_asset_disk_path(db_path: Path, media_root: Path, asset_id: str) -> Path:
    rows = db.query_readonly(
        db_path,
        "SELECT b.relative_path FROM project_assets pa JOIN blobs b ON b.id = pa.blob_id WHERE pa.id = ?",
        (asset_id,),
    )
    assert len(rows) == 1, (asset_id, rows)
    return media_root / rows[0]["relative_path"]


def blobs_count(db_path: Path) -> int:
    rows = db.query_readonly(db_path, "SELECT COUNT(*) AS cnt FROM blobs")
    return int(rows[0]["cnt"])


def boxes_overlap(a: dict[str, float], b: dict[str, float]) -> bool:
    return not (
        a["x"] + a["width"] <= b["x"]
        or b["x"] + b["width"] <= a["x"]
        or a["y"] + a["height"] <= b["y"]
        or b["y"] + b["height"] <= a["y"]
    )


def rects_overlap(a: dict[str, float], b: dict[str, float]) -> bool:
    return not (
        a["right"] <= b["left"] + 0.5
        or b["right"] <= a["left"] + 0.5
        or a["bottom"] <= b["top"] + 0.5
        or b["bottom"] <= a["top"] + 0.5
    )


def ensure_focus(automation: Automation, rd: RemoteDesktopSession) -> None:
    for _ in range(3):
        if automation.eval("return document.hasFocus();"):
            return
        rd.press_tab()
        time.sleep(0.2)
    raise AssertionError("page never gained keyboard focus")


def canvas_entries_by_id(automation: Automation, project_id: str) -> dict[str, dict[str, Any]]:
    nodes = dom.mygo_call(automation, "Projects.GetCanvas", project_id)["nodes"]
    return {str(entry["node"]["id"]): entry for entry in nodes}


def assert_no_overlap_with(entry: dict[str, Any], others: list[dict[str, Any]], label: str) -> None:
    for other in others:
        if other["node"]["id"] == entry["node"]["id"]:
            continue
        assert not boxes_overlap(other, entry), (label, other, entry)


def make_segmented_mp4(
    path: Path,
    segments: list[tuple[str, float]],
    *,
    width: int = 320,
    height: int = 180,
    fps: int = 10,
    with_audio: bool = False,
) -> bytes:
    """用 ffmpeg 合成多时段明显纯色分段的 MP4 测试视频（不提交大二进制素材到仓库）"""
    ffmpeg = shutil.which("ffmpeg")
    if not ffmpeg:
        raise RuntimeError("video_editing E2E requires ffmpeg")
    path.parent.mkdir(parents=True, exist_ok=True)
    cmd = [ffmpeg, "-y", "-nostdin", "-v", "error"]
    total_duration = sum(duration for _, duration in segments)
    for color_name, duration in segments:
        r, g, b = PALETTE[color_name]
        cmd.extend(["-f", "lavfi", "-i", f"color=c=0x{r:02x}{g:02x}{b:02x}:s={width}x{height}:r={fps}:d={duration}"])
    if with_audio:
        cmd.extend(["-f", "lavfi", "-i", f"sine=frequency=440:sample_rate=44100:duration={total_duration}"])
    concat_inputs = "".join(f"[{idx}:v]" for idx in range(len(segments)))
    cmd.extend([
        "-filter_complex", f"{concat_inputs}concat=n={len(segments)}:v=1:a=0[v]",
        "-map", "[v]",
    ])
    if with_audio:
        cmd.extend(["-map", f"{len(segments)}:a", "-c:a", "aac", "-b:a", "64k", "-shortest"])
    cmd.extend(["-c:v", "libx264", "-pix_fmt", "yuv420p", "-movflags", "+faststart", str(path)])
    subprocess.run(cmd, check=True, stdin=subprocess.DEVNULL, capture_output=True, timeout=30)
    return path.read_bytes()


@lru_cache(maxsize=4)
def _ffmpeg_version_line(ffmpeg: str) -> str:
    result = subprocess.run(
        [ffmpeg, "-version"], check=True, stdin=subprocess.DEVNULL, capture_output=True, text=True, timeout=10
    )
    lines = result.stdout.splitlines()
    return lines[0].strip() if lines else ""


def _try_reuse_cached_media(
    cached_media: Path, cached_meta: Path, path: Path, *, ext: str, cache_key: str
) -> bytes | None:
    if not (cached_media.is_file() and cached_meta.is_file()):
        return None
    try:
        meta = json.loads(cached_meta.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return None
    version = meta.get("schema_version") if isinstance(meta, dict) else None
    expected_sha = meta.get("sha256") if isinstance(meta, dict) else None
    if not (
        type(version) is int
        and version == MEDIA_CACHE_SCHEMA_VERSION
        and isinstance(expected_sha, str)
        and len(expected_sha) == 64
    ):
        return None
    try:
        shutil.copyfile(cached_media, path)
        data = path.read_bytes()
    except OSError:
        return None
    if data and hashlib.sha256(data).hexdigest() == expected_sha:
        print(f"reusing cached E2E media ({ext}, {cache_key[:12]}): {cached_media}", flush=True)
        return data
    return None


def _generate_or_reuse_cached_media(
    path: Path, *, ext: str, args: list[str], timeout: int, label: str
) -> bytes:
    ffmpeg = shutil.which("ffmpeg")
    if not ffmpeg:
        raise RuntimeError(f"{label} requires ffmpeg")
    version_line = _ffmpeg_version_line(ffmpeg)
    key_payload = {
        "schema_version": MEDIA_CACHE_SCHEMA_VERSION,
        "ffmpeg_version": version_line,
        "ext": ext,
        "args": args,
    }
    cache_key = hashlib.sha256(
        json.dumps(key_payload, sort_keys=True, separators=(",", ":")).encode("utf-8")
    ).hexdigest()[:24]
    cache_dir = MEDIA_CACHE_ROOT / cache_key
    cached_media = cache_dir / f"media.{ext}"
    cached_meta = cache_dir / "meta.json"
    path.parent.mkdir(parents=True, exist_ok=True)

    if (
        reused := _try_reuse_cached_media(
            cached_media, cached_meta, path, ext=ext, cache_key=cache_key
        )
    ) is not None:
        return reused

    MEDIA_CACHE_ROOT.mkdir(parents=True, exist_ok=True)
    unique = f"{os.getpid()}.{uuid.uuid4().hex}"
    tmp_dir = MEDIA_CACHE_ROOT / f".{cache_key}.{unique}.tmp"
    stale_dir = MEDIA_CACHE_ROOT / f".{cache_key}.{unique}.stale"
    tmp_media = tmp_dir / f"media.{ext}"
    tmp_meta = tmp_dir / "meta.json"
    try:
        tmp_dir.mkdir(mode=0o755, exist_ok=False)
        subprocess.run(
            [ffmpeg, "-y", "-nostdin", "-v", "error", *args, str(tmp_media)],
            check=True,
            stdin=subprocess.DEVNULL,
            capture_output=True,
            timeout=timeout,
        )
        data = tmp_media.read_bytes()
        digest = hashlib.sha256(data).hexdigest()
        shutil.copyfile(tmp_media, path)
        tmp_meta.write_text(
            json.dumps({"schema_version": MEDIA_CACHE_SCHEMA_VERSION, "sha256": digest}) + "\n",
            encoding="utf-8",
        )
        # 单目录原子发布媒体与元数据，避免双文件分步覆盖留下摘要错配缓存
        try:
            os.rename(tmp_dir, cache_dir)
        except OSError:
            if (
                reused := _try_reuse_cached_media(
                    cached_media, cached_meta, path, ext=ext, cache_key=cache_key
                )
            ) is not None:
                return reused
            try:
                os.replace(cache_dir, stale_dir)
                os.rename(tmp_dir, cache_dir)
            except OSError:
                return data
        print(f"generated and cached E2E media ({ext}, {cache_key[:12]}): {cached_media}", flush=True)
        return data
    finally:
        for leftover in (tmp_dir, stale_dir):
            shutil.rmtree(leftover, ignore_errors=True)


def make_transcode_stress_mp4(path: Path, *, duration_s: int = 45) -> bytes:
    """合成高噪点 720p 带音轨 MP4：夹具以 ultrafast 快速生成，默认 medium 重编码需数秒以便验收进度、退出拦截与取消"""
    args = [
        "-filter_threads", "1",
        "-f", "lavfi", "-i", f"testsrc2=s=1280x720:r=30:d={duration_s}",
        "-f", "lavfi", "-i", f"sine=frequency=440:sample_rate=44100:duration={duration_s}",
        "-vf", "noise=alls=18:allf=t+u:all_seed=42",
        "-c:v", "libx264", "-preset", "ultrafast", "-crf", "34", "-pix_fmt", "yuv420p",
        "-c:a", "aac", "-b:a", "64k", "-threads", "1", "-shortest", "-movflags", "+faststart",
        "-fflags", "+bitexact", "-flags:v", "+bitexact", "-flags:a", "+bitexact", "-map_metadata", "-1",
    ]
    return _generate_or_reuse_cached_media(path, ext="mp4", args=args, timeout=60, label="video_editing E2E")


def make_transcode_stress_ogg(path: Path, *, duration_s: int = 360) -> bytes:
    """合成粉红噪声单声道 48kHz OGG Vorbis：低质量快速生成，audio_fade 按 q5 重编码耗时数秒便于观测进度与取消"""
    args = [
        "-filter_threads", "1",
        "-f", "lavfi", "-i",
        f"anoisesrc=color=pink:amplitude=0.4:sample_rate=48000:duration={duration_s}:seed=42",
        "-ac", "1", "-c:a", "libvorbis", "-q:a", "1", "-threads", "1",
        "-fflags", "+bitexact", "-flags:a", "+bitexact", "-map_metadata", "-1",
    ]
    return _generate_or_reuse_cached_media(path, ext="ogg", args=args, timeout=60, label="video_editing E2E")


def decode_audio_to_pcm(path: Path, *, sample_rate: int = 16000) -> bytes:
    ffmpeg = shutil.which("ffmpeg")
    if not ffmpeg:
        raise RuntimeError("audio_fade E2E requires ffmpeg")
    result = subprocess.run(
        [ffmpeg, "-v", "error", "-nostdin", "-i", str(path), "-vn", "-ac", "1", "-ar", str(sample_rate), "-f", "s16le", "-"],
        check=True,
        stdin=subprocess.DEVNULL,
        capture_output=True,
        timeout=30,
    )
    return result.stdout


def assert_task_list_popover_layout(
    automation: Automation, label: str, *, check_no_cjk: bool = False
) -> None:
    dom.wait_selector(automation, "[data-testid=task-list-popover]", f"{label} popover", visible=True)
    if check_no_cjk:
        assert_no_cjk(automation, label)
    assert_layout_clean(automation, label)
    snap = automation.eval(
        """
        const pop = document.querySelector('[data-testid=task-list-popover]');
        const pr = pop.getBoundingClientRect();
        const cards = [...pop.querySelectorAll('[data-target-kind="derived"][data-driver-kind="local"]')].map((card) => {
          const cr = card.getBoundingClientRect();
          const title = card.querySelector('[data-testid=task-item-title]')?.getBoundingClientRect() ?? null;
          const op = card.querySelector('[data-testid=task-item-operation]')?.getBoundingClientRect() ?? null;
          const cancelBtn = card.querySelector('[data-testid^=task-action-cancel-]')?.getBoundingClientRect() ?? null;
          const badge = card.querySelector('[data-testid=task-item-main] .tabular-nums')?.getBoundingClientRect() ?? null;
          return {
            id: card.getAttribute('data-testid'),
            status: card.getAttribute('data-task-status'),
            left: cr.left, right: cr.right, top: cr.top, bottom: cr.bottom,
            sw: card.scrollWidth, cw: card.clientWidth,
            title, op, cancelBtn, badge,
          };
        });
        return {
          vw: innerWidth, vh: innerHeight,
          docOverflow: document.documentElement.scrollWidth > innerWidth + 1,
          pop: { left: pr.left, right: pr.right, top: pr.top, bottom: pr.bottom, sw: pop.scrollWidth, cw: pop.clientWidth },
          cards,
        };
        """
    )
    assert not snap["docOverflow"], (label, snap)
    pr = snap["pop"]
    assert pr["left"] >= -0.5 and pr["right"] <= snap["vw"] + 0.5, (label, snap)
    assert pr["top"] >= -0.5 and pr["bottom"] <= snap["vh"] + 0.5, (label, snap)
    assert pr["sw"] <= pr["cw"] + 1, (label, snap)
    for card in snap["cards"]:
        assert card["sw"] <= card["cw"] + 1, (label, card)
        assert card["left"] >= pr["left"] - 1.0 and card["right"] <= pr["right"] + 1.0, (label, card, pr)
        if card["cancelBtn"]:
            cb = card["cancelBtn"]
            assert cb["left"] >= pr["left"] - 1.0 and cb["right"] <= pr["right"] + 1.0, (label, cb, pr)
            assert cb["top"] >= -0.5 and cb["bottom"] <= snap["vh"] + 0.5, (label, cb, snap["vh"])


def open_task_list(automation: Automation, rd: RemoteDesktopSession) -> None:
    if not dom.exists(automation, "[data-testid=task-list-popover]"):
        rd.click_selector(automation, "[data-testid=task-list-trigger]")
        dom.wait_selector(automation, "[data-testid=task-list-popover]", "task list popover open", visible=True)


def close_task_list(automation: Automation, rd: RemoteDesktopSession) -> None:
    if dom.exists(automation, "[data-testid=task-list-popover]"):
        rd.press_keycode(KEY_ESC)
        dom.wait_selector(automation, "[data-testid=task-list-popover]", "task list popover close", absent=True)


def wait_local_job(
    automation: Automation,
    job_id: str,
    predicate: Any,
    label: str,
    *,
    timeout: float = 45.0,
) -> dict[str, Any]:
    def find_match() -> dict[str, Any] | None:
        task = dom.mygo_call(automation, "Generation.GetTask", job_id)
        return task if task and predicate(task) else None

    return wait_until(find_match, label, timeout=timeout, interval=0.1)
