"""视频变速、倒放与往返循环（video_speed）代表性 E2E 闭环（由 video_editing 套件调用）"""

from __future__ import annotations

import json
from pathlib import Path
import re
import shutil
import subprocess
from typing import Any

from e2e import dom
from e2e.harness import Automation, SuiteContext, wait_for, wait_until
from e2e.i18n_checks import assert_layout_clean
from e2e.media_editor_helpers import (
    assert_no_overlap_with,
    canvas_entries_by_id,
    list_cloud_tasks,
    list_project_tasks,
    lookup_asset_disk_path,
    lookup_node_asset_disk_info,
    make_segmented_mp4,
)
from e2e.media_fixtures import sha256_hex
from e2e.remote_desktop import KEY_ESC, RemoteDesktopSession

SPEED_ARCHIVE_RE = {
    "normal": re.compile(r"-speed-(\d+)pct\.mp4$"),
    "reverse": re.compile(r"-reverse-(\d+)pct\.mp4$"),
    "ping_pong": re.compile(r"-pingpong-(\d+)pct\.mp4$"),
}


def _probe_video_streams(path: Path) -> dict[str, Any]:
    ffprobe = shutil.which("ffprobe")
    if not ffprobe:
        raise RuntimeError("video_editing E2E requires ffprobe")
    res = subprocess.run(
        [
            ffprobe, "-v", "error",
            "-show_entries", "format=duration:stream=codec_type,width,height",
            "-of", "json", str(path),
        ],
        check=True,
        stdin=subprocess.DEVNULL,
        capture_output=True,
        timeout=20,
    )
    data = json.loads(res.stdout.decode("utf-8"))
    streams = data.get("streams", [])
    video = next((s for s in streams if s.get("codec_type") == "video"), None)
    has_audio = any(s.get("codec_type") == "audio" for s in streams)
    duration_s = float(data.get("format", {}).get("duration", 0.0))
    return {
        "duration_ms": round(duration_s * 1000),
        "has_video": video is not None,
        "has_audio": has_audio,
        "width": int(video["width"]) if video else 0,
        "height": int(video["height"]) if video else 0,
    }


def _wait_video_speed_modal_ready(automation: Automation, label: str) -> None:
    dom.wait_selector(automation, "[data-testid=video-editor-modal]", f"{label} modal open", visible=True)
    wait_for(
        automation,
        "const tab=document.querySelector('[data-testid=video-editor-tool-speed]');"
        "const v=document.querySelector('[data-testid=video-speed-video]');"
        "return Boolean(tab&&tab.getAttribute('aria-selected')==='true'"
        "&&v&&v.readyState>=1&&Number.isFinite(v.duration)&&v.duration>0);",
        f"{label} video metadata ready",
        timeout=15.0,
    )
    wait_for(
        automation,
        "const btn=document.querySelector('[data-testid=video-speed-confirm]');"
        "return Boolean(btn&&btn.disabled);",
        f"{label} initial normal+1x disabled state",
    )


def _verify_video_speed_derivation_db(
    db_path: Path,
    media_root: Path,
    node_id: str,
    *,
    expected_source_asset_id: str,
    expected_mode: str,
    expected_speed_percent: int,
    expected_audio_mode: str,
    expected_has_audio: bool,
    expected_output_ms: int,
    duration_tolerance_ms: int = 350,
    expected_size: tuple[int, int] | None = None,
) -> dict[str, Any]:
    info = lookup_node_asset_disk_info(db_path, media_root, node_id)
    assert info["mime_type"] == "video/mp4", info
    assert info["asset_kind"] == "video", info
    assert info["operation"] == "video_speed", info
    assert info["input_kind"] == "video" and info["input_role"] == "source", info
    assert info["input_asset_id"] == expected_source_asset_id, info

    match = SPEED_ARCHIVE_RE[expected_mode].search(str(info["asset_name"]))
    assert match and int(match.group(1)) == expected_speed_percent, info["asset_name"]

    params = json.loads(info["params_json"])
    assert params["mode"] == expected_mode, params
    assert params["speed_percent"] == expected_speed_percent, params
    assert params["audio_mode"] == expected_audio_mode, params
    assert params["has_audio"] is expected_has_audio, params
    assert params["source_duration_ms"] > 0, params
    assert abs(params["output_duration_ms"] - expected_output_ms) <= duration_tolerance_ms, (
        params, expected_output_ms, duration_tolerance_ms,
    )
    assert params["output_width"] % 2 == 0 and params["output_height"] % 2 == 0, params
    if expected_size is not None:
        assert (params["output_width"], params["output_height"]) == expected_size, params
    assert info["disk_path"].is_file() and info["disk_path"].stat().st_size > 0, info["disk_path"]

    probed = _probe_video_streams(info["disk_path"])
    assert probed["has_video"] is True, probed
    assert probed["has_audio"] is expected_has_audio, probed
    assert abs(probed["duration_ms"] - expected_output_ms) <= duration_tolerance_ms, (
        probed, expected_output_ms, duration_tolerance_ms,
    )
    if expected_size is not None:
        assert (probed["width"], probed["height"]) == expected_size, probed
    info["params"] = params
    info["probed"] = probed
    return info


def _viewport_transform(automation: Automation) -> str:
    return str(
        automation.eval(
            "return document.querySelector('.react-flow__viewport')?.style.transform || '';"
        )
    )


def run_video_speed_flow(
    automation: Automation,
    ctx: SuiteContext,
    rd: RemoteDesktopSession,
    project_id: str,
    db_path: Path,
    media_root: Path,
    temp_path: Path,
) -> None:
    """运行域 11 video_speed 代表性闭环：空视频隐藏入口 + reverse 1× sync 提交落盘、时长/音轨与可播放校验"""
    empty_vid = dom.add_node_at(automation, "video", 200, 720)
    dom.context_menu(automation, f'[data-id="{empty_vid}"] .node-main-card')
    dom.wait_selector(automation, "[data-testid=node-context-menu]", "empty video context menu", visible=True)
    assert not dom.exists(automation, "[data-testid=node-context-speed-video]")
    rd.press_keycode(KEY_ESC)
    dom.wait_selector(automation, "[data-testid=node-context-menu]", "empty video context menu closed", absent=True)

    src_path = temp_path / "speed-source.mp4"
    src_bytes = make_segmented_mp4(src_path, [("red", 1.0), ("green", 1.0), ("blue", 1.0)], with_audio=True)
    src_sha = sha256_hex(src_bytes)
    src_asset_id = dom.import_node_media(automation, empty_vid, src_path)
    wait_for(
        automation,
        f"const v=document.querySelector('[data-id=\"{empty_vid}\"] video');"
        "return Boolean(v&&v.getAttribute('src')&&v.readyState>=1);",
        "speed source video ready",
    )
    src_before = dom.get_node(automation, empty_vid)
    src_name = str(src_before["name"])
    tasks_before = len(list_cloud_tasks(automation, project_id))
    known_ids = {str(j["id"]) for j in list_project_tasks(automation, project_id)}

    dom.click_node_action_edit(automation, empty_vid, "speed-video", rd=rd)
    _wait_video_speed_modal_ready(automation, "reverse 1x modal")
    rd.click_selector(automation, "[data-testid=video-speed-mode-reverse]")
    wait_for(
        automation,
        "return !document.querySelector('[data-testid=video-speed-confirm]')?.disabled;",
        "reverse 1x submit enabled",
    )
    assert_layout_clean(automation, "zh 1280x860 reverse 1x modal")
    ctx.capture_scene(automation, "video-editing-11-speed-modal.png")

    vp_before = _viewport_transform(automation)
    rd.click_selector(automation, "[data-testid=video-speed-confirm]")
    dom.wait_selector(automation, "[data-testid=video-editor-modal]", "reverse 1x modal closed", absent=True)

    rev_job = wait_until(
        lambda: next(
            (
                j
                for j in list_project_tasks(automation, project_id)
                if j.get("id") not in known_ids
                and j.get("operation") == "video_speed"
                and j.get("source_node_id") == empty_vid
                and j.get("status") == "succeeded"
            ),
            None,
        ),
        "reverse 1x sync succeeded",
        timeout=45.0,
        interval=0.1,
    )
    rev_id = str(rev_job["output_node_id"])
    wait_for(
        automation,
        f"return Boolean(document.querySelector('[data-id=\"{rev_id}\"]'))"
        f"&&Boolean(document.querySelector('.react-flow__edge[data-id=\"{empty_vid}->{rev_id}\"]'))"
        f"&&document.querySelector('[data-testid=canvas-notice]')?.tagName==='BUTTON';",
        "reverse node, wire, and clickable completion notice landed",
    )
    assert _viewport_transform(automation) == vp_before, "completion notice must keep camera static"
    rd.click_selector(automation, "[data-testid=canvas-notice]")
    wait_for(
        automation,
        f"const sel=[...document.querySelectorAll('.react-flow__node.selected')].map(n=>n.dataset.id);"
        f"return sel.length===1&&sel[0]==={json.dumps(rev_id)};",
        "clicking speed completion notice focuses new reverse node",
    )
    assert not dom.exists(automation, "[data-testid=node-configuration-dock]")

    after_rev = canvas_entries_by_id(automation, project_id)
    rev_entry = after_rev[rev_id]
    src_entry = after_rev[empty_vid]
    assert rev_entry["node"]["name"] == f"{src_name} · 倒放", rev_entry["node"]["name"]
    assert rev_entry["node"]["media"]["has_derivation"] is True and rev_entry["node"]["media"]["has_metadata"] is False
    assert rev_entry["x"] >= src_entry["x"] + src_entry["width"] - 0.5
    assert_no_overlap_with(rev_entry, list(after_rev.values()), "reverse node overlap")

    _verify_video_speed_derivation_db(
        db_path, media_root, rev_id,
        expected_source_asset_id=src_asset_id,
        expected_mode="reverse",
        expected_speed_percent=100,
        expected_audio_mode="sync",
        expected_has_audio=True,
        expected_output_ms=3000,
        expected_size=(320, 180),
    )

    # 校验输出节点 <video> 可真实加载并播放
    wait_for(
        automation,
        f"const v=document.querySelector('[data-id=\"{rev_id}\"] video');"
        "return Boolean(v&&v.readyState>=1&&Number.isFinite(v.duration)&&Math.abs(v.duration-3.0)<=0.35);",
        "reverse output video metadata playable",
        timeout=10.0,
    )
    automation.eval(f"document.querySelector('[data-id=\"{rev_id}\"] video').muted=true;return true;")
    dom.click(automation, f"[data-testid=video-play-{rev_id}]")
    wait_for(
        automation,
        f"const v=document.querySelector('[data-id=\"{rev_id}\"] video');"
        "return Boolean(v&&!v.paused&&v.currentTime>0);",
        "reverse output video playing",
        timeout=8.0,
    )
    dom.click(automation, f"[data-testid=video-play-{rev_id}]")

    src_after = dom.get_node(automation, empty_vid)
    for key in ("current_asset_id", "selected_version_id", "version_count", "node_references"):
        assert src_after[key] == src_before[key], (key, src_before[key], src_after[key])
    assert sha256_hex(lookup_asset_disk_path(db_path, media_root, src_asset_id)) == src_sha
    assert len(list_cloud_tasks(automation, project_id)) == tasks_before
