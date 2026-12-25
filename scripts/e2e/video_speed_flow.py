"""视频变速、倒放与往返循环（video_speed）E2E 闭环（由 video_editing 套件调用）"""

from __future__ import annotations

import json
import math
from pathlib import Path
import re
import shutil
import struct
import subprocess
import time
from typing import Any

from e2e import db, dom
from e2e.audio_fade_flow import _decode_audio_to_pcm
from e2e.harness import Automation, SuiteContext, wait_for, wait_until
from e2e.i18n_checks import assert_layout_clean, assert_no_cjk
from e2e.media_fixtures import sha256_hex
from e2e.remote_desktop import KEY_ESC, KEY_Z, RemoteDesktopSession
from e2e.video_trim_flow import (
    PALETTE,
    RUNNING_PROGRESS_EN_RE,
    RUNNING_PROGRESS_ZH_RE,
    _assert_no_overlap_with,
    _assert_task_list_popover_layout,
    _blobs_count,
    _canvas_entries_by_id,
    _close_task_list,
    _ensure_focus,
    _lookup_asset_disk_path,
    _lookup_node_asset_disk_info,
    _make_transcode_stress_mp4,
    _open_task_list,
    _rects_overlap,
    _wait_local_job,
)
from e2e.version_branch_flow import node_versions

SPEED_ARCHIVE_RE = {
    "normal": re.compile(r"-speed-(\d+)pct\.mp4$"),
    "reverse": re.compile(r"-reverse-(\d+)pct\.mp4$"),
    "ping_pong": re.compile(r"-pingpong-(\d+)pct\.mp4$"),
}
DURATION_TS_RE = re.compile(r"^\d{2}:\d{2}\.\d{1,3}$")
EN_XA_MENU_FILE = "[Ƒîļé one]"
EN_XA_MENU_QUIT = "[Ǫûîţ Ķûŕöƀåķö one two]"


def _require_tool(name: str) -> str:
    path = shutil.which(name)
    if not path:
        raise RuntimeError(f"video_editing E2E requires {name}")
    return path


def _make_av_tone_color_mp4(
    path: Path,
    segments: list[tuple[str, float, float]],
    *,
    width: int = 320,
    height: int = 180,
    fps: int = 10,
) -> bytes:
    """合成颜色段与音调严格同步对齐的 MP4 测试素材（每项为 color, duration_s, freq_hz）"""
    ffmpeg = _require_tool("ffmpeg")
    path.parent.mkdir(parents=True, exist_ok=True)
    cmd = [ffmpeg, "-y", "-nostdin", "-v", "error"]
    for color_name, duration_s, freq_hz in segments:
        r, g, b = PALETTE[color_name]
        cmd.extend([
            "-f", "lavfi", "-i", f"color=c=0x{r:02x}{g:02x}{b:02x}:s={width}x{height}:r={fps}:d={duration_s}",
            "-f", "lavfi", "-i", f"sine=frequency={freq_hz}:sample_rate=48000:duration={duration_s}",
        ])
    concat_inputs = "".join(f"[{idx * 2}:v][{idx * 2 + 1}:a]" for idx in range(len(segments)))
    cmd.extend([
        "-filter_complex", f"{concat_inputs}concat=n={len(segments)}:v=1:a=1[v][a]",
        "-map", "[v]", "-map", "[a]",
        "-c:v", "libx264", "-pix_fmt", "yuv420p",
        "-c:a", "aac", "-b:a", "64k",
        "-movflags", "+faststart",
        str(path),
    ])
    subprocess.run(cmd, check=True, stdin=subprocess.DEVNULL, capture_output=True, timeout=30)
    return path.read_bytes()


def _make_long_silent_mp4(path: Path, *, duration_s: int = 62) -> bytes:
    """快速合成超过 60s 的轻量静音 MP4，仅用于验证倒放/往返时长上限守卫"""
    ffmpeg = _require_tool("ffmpeg")
    path.parent.mkdir(parents=True, exist_ok=True)
    cmd = [
        ffmpeg, "-y", "-nostdin", "-v", "error",
        "-f", "lavfi", "-i", f"color=c=0x204060:s=160x90:r=5:d={duration_s}",
        "-c:v", "libx264", "-preset", "ultrafast", "-crf", "40", "-pix_fmt", "yuv420p",
        "-movflags", "+faststart",
        str(path),
    ]
    subprocess.run(cmd, check=True, stdin=subprocess.DEVNULL, capture_output=True, timeout=30)
    return path.read_bytes()


def _probe_video_streams(path: Path) -> dict[str, Any]:
    ffprobe = _require_tool("ffprobe")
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


def _sample_video_color_at(path: Path, time_s: float) -> str:
    ffmpeg = _require_tool("ffmpeg")
    res = subprocess.run(
        [
            ffmpeg, "-v", "error", "-nostdin",
            "-ss", f"{time_s:.3f}", "-i", str(path),
            "-frames:v", "1", "-vf", "scale=16:16",
            "-f", "rawvideo", "-pix_fmt", "rgb24", "-",
        ],
        check=True,
        stdin=subprocess.DEVNULL,
        capture_output=True,
        timeout=20,
    )
    raw = res.stdout
    assert len(raw) == 16 * 16 * 3, f"expected 16x16 rgb24 frame at {time_s}s, got {len(raw)} bytes"
    off = (8 * 16 + 8) * 3
    r, g, b = raw[off], raw[off + 1], raw[off + 2]
    best_name, best_dist = min(
        ((name, (r - wr) ** 2 + (g - wg) ** 2 + (b - wb) ** 2) for name, (wr, wg, wb) in PALETTE.items()),
        key=lambda item: item[1],
    )
    assert best_dist <= 40**2 * 3, f"pixel rgb=({r},{g},{b}) at {time_s}s too far from palette (best={best_name}, dist2={best_dist})"
    return best_name


def _goertzel_power(samples: tuple[int, ...], sample_rate: int, freq_hz: float) -> float:
    omega = 2.0 * math.pi * freq_hz / sample_rate
    coeff = 2.0 * math.cos(omega)
    s1 = 0.0
    s2 = 0.0
    for sample in samples:
        s0 = sample + coeff * s1 - s2
        s2 = s1
        s1 = s0
    power = s1 * s1 + s2 * s2 - coeff * s1 * s2
    return math.sqrt(max(0.0, power)) / max(1, len(samples))


def _dominant_freq_hz(
    pcm_s16le: bytes,
    *,
    start_s: float,
    end_s: float,
    sample_rate: int = 16000,
    candidates: tuple[float, ...] = (330.0, 660.0, 1320.0),
) -> float:
    total_samples = len(pcm_s16le) // 2
    lo = max(0, min(total_samples, int(start_s * sample_rate)))
    hi = max(lo, min(total_samples, int(end_s * sample_rate)))
    assert hi - lo > sample_rate // 10, f"audio window [{start_s}, {end_s}] too short"
    chunk = pcm_s16le[lo * 2 : hi * 2]
    samples = struct.unpack(f"<{len(chunk) // 2}h", chunk)
    ranked = sorted(
        ((freq, _goertzel_power(samples, sample_rate, freq)) for freq in candidates),
        key=lambda item: item[1],
        reverse=True,
    )
    best_freq, best_mag = ranked[0]
    second_mag = ranked[1][1] if len(ranked) > 1 else 0.0
    assert best_mag > 100.0 and best_mag > second_mag * 3.0, (start_s, end_s, ranked)
    return best_freq


def _wait_video_speed_modal_ready(automation: Automation, label: str) -> None:
    dom.wait_selector(automation, "[data-testid=video-speed-modal]", f"{label} modal open", visible=True)
    wait_for(
        automation,
        "const v=document.querySelector('[data-testid=video-speed-video]');"
        "return Boolean(v&&v.readyState>=1&&Number.isFinite(v.duration)&&v.duration>0);",
        f"{label} video metadata ready",
        timeout=15.0,
    )
    wait_for(
        automation,
        "const btn=document.querySelector('[data-testid=video-speed-confirm]');"
        "return Boolean(btn&&btn.disabled&&document.querySelector('[data-testid=video-speed-unchanged-hint]'));",
        f"{label} initial normal+1x disabled state",
    )


def _assert_video_speed_modal_layout(
    automation: Automation,
    label: str,
    *,
    check_no_cjk: bool = False,
    expect_reverse_warning: bool = False,
) -> None:
    dom.wait_selector(automation, "[data-testid=video-speed-modal]", f"{label} modal", visible=True)
    if check_no_cjk:
        assert_no_cjk(automation, label)
    assert_layout_clean(automation, label)
    snap = automation.eval(
        """
        const modal = document.querySelector('[data-testid=video-speed-modal]');
        const mr = modal.getBoundingClientRect();
        const rectOf = (sel) => {
          const el = modal.querySelector(sel);
          if (!el) return null;
          const r = el.getBoundingClientRect();
          return {
            sel, left: r.left, right: r.right, top: r.top, bottom: r.bottom,
            width: r.width, height: r.height, sw: el.scrollWidth, cw: el.clientWidth,
          };
        };
        const items = [
          '.image-editor-header',
          '[data-testid=video-speed-stage]',
          '[data-testid=video-speed-play-toggle]',
          '[data-testid=video-speed-timeline-track]',
          '[data-testid=video-speed-playhead]',
          '[data-testid=video-speed-clock]',
          '[data-testid=video-speed-reset]',
          '[data-testid=video-speed-mode-normal]',
          '[data-testid=video-speed-mode-reverse]',
          '[data-testid=video-speed-mode-ping_pong]',
          '[data-testid=video-speed-audio-sync]',
          '[data-testid=video-speed-audio-mute]',
          '[data-testid=video-speed-preset-25]',
          '[data-testid=video-speed-preset-50]',
          '[data-testid=video-speed-preset-75]',
          '[data-testid=video-speed-preset-100]',
          '[data-testid=video-speed-preset-150]',
          '[data-testid=video-speed-preset-200]',
          '[data-testid=video-speed-preset-400]',
          '[data-testid=video-speed-slider]',
          '[data-testid=video-speed-input]',
          '.image-editor-footer .image-editor-actions button:first-child',
          '[data-testid=video-speed-confirm]',
        ].map(rectOf);
        const modeTabs = [
          '[data-testid=video-speed-mode-normal]',
          '[data-testid=video-speed-mode-reverse]',
          '[data-testid=video-speed-mode-ping_pong]',
        ].map(rectOf);
        const audioTabs = [
          '[data-testid=video-speed-audio-sync]',
          '[data-testid=video-speed-audio-mute]',
        ].map(rectOf);
        const presets = [...modal.querySelectorAll('.video-speed-presets button')].map((el) => {
          const r = el.getBoundingClientRect();
          return { sel: el.dataset.testid, left: r.left, right: r.right, top: r.top, bottom: r.bottom };
        });
        const hint = rectOf('[data-testid=video-speed-unchanged-hint]');
        const warning = rectOf('[data-testid=video-speed-reverse-too-long]');
        const actions = rectOf('.image-editor-actions');
        const deck = rectOf('.video-speed-deck');
        const transportItems = [
          '[data-testid=video-speed-play-toggle]',
          '[data-testid=video-speed-timeline-track]',
          '[data-testid=video-speed-clock]',
          '[data-testid=video-speed-reset]',
        ].map(rectOf);
        const speedRowItems = [
          '.video-speed-presets',
          '[data-testid=video-speed-slider-wrap]',
          '.video-speed-input-wrap',
        ].map((sel) => sel === '[data-testid=video-speed-slider-wrap]' ? rectOf('.video-speed-slider-wrap') : rectOf(sel));
        return {
          vw: innerWidth, vh: innerHeight,
          docOverflow: document.documentElement.scrollWidth > innerWidth + 1,
          modal: { left: mr.left, right: mr.right, top: mr.top, bottom: mr.bottom, sw: modal.scrollWidth, cw: modal.clientWidth },
          items, modeTabs, audioTabs, presets, hint, warning, actions, deck, transportItems, speedRowItems,
        };
        """
    )
    assert not snap["docOverflow"], (label, snap)
    mr = snap["modal"]
    assert mr["left"] >= -0.5 and mr["right"] <= snap["vw"] + 0.5, (label, snap)
    assert mr["top"] >= -0.5 and mr["bottom"] <= snap["vh"] + 0.5, (label, snap)
    assert mr["sw"] <= mr["cw"] + 1, (label, snap)
    for item in snap["items"]:
        assert item is not None, (label, snap)
        assert item["width"] > 0 and item["height"] > 0, (label, item)
        assert item["left"] >= mr["left"] - 1.0 and item["right"] <= mr["right"] + 1.0, (label, item, mr)
        assert item["top"] >= mr["top"] - 1.0 and item["bottom"] <= mr["bottom"] + 1.0, (label, item, mr)
        assert item["left"] >= -0.5 and item["right"] <= snap["vw"] + 0.5, (label, item, snap["vw"])
        assert item["top"] >= -0.5 and item["bottom"] <= snap["vh"] + 0.5, (label, item, snap["vh"])
    stage = next(item for item in snap["items"] if item["sel"] == "[data-testid=video-speed-stage]")
    assert stage["height"] >= 100.0, (label, stage)
    for group_name, rects in (
        ("modeTabs", snap["modeTabs"]),
        ("audioTabs", snap["audioTabs"]),
        ("presets", snap["presets"]),
        ("transportItems", snap["transportItems"]),
        ("speedRowItems", snap["speedRowItems"]),
    ):
        for idx, rect in enumerate(rects):
            for other in rects[idx + 1 :]:
                assert not _rects_overlap(rect, other), (label, group_name, rect, other)
    if snap["hint"] and snap["actions"]:
        assert not _rects_overlap(snap["hint"], snap["actions"]), (label, snap["hint"], snap["actions"])
    if expect_reverse_warning:
        warn = snap["warning"]
        assert warn is not None and warn["width"] > 0 and warn["height"] > 0, (label, snap)
        assert warn["left"] >= mr["left"] - 1.0 and warn["right"] <= mr["right"] + 1.0, (label, warn, mr)
        assert warn["top"] >= mr["top"] - 1.0 and warn["bottom"] <= mr["bottom"] + 1.0, (label, warn, mr)
        assert not _rects_overlap(warn, snap["deck"]), (label, warn, snap["deck"])
        assert not _rects_overlap(warn, snap["actions"]), (label, warn, snap["actions"])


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
    info = _lookup_node_asset_disk_info(db_path, media_root, node_id)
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


def _verify_video_speed_source_info_drawer(
    automation: Automation,
    ctx: SuiteContext,
    node_id: str,
    *,
    locale_tag: str,
    expected_mode_label: str | None,
    expected_speed_text: str,
    expected_size_text: str,
    expected_audio_label: str | None,
    screenshot_name: str | None = None,
) -> None:
    is_zh = locale_tag == "zh-Hans"
    is_en = locale_tag == "en"
    dom.context_menu(automation, f'[data-id="{node_id}"] .node-main-card')
    dom.wait_selector(automation, "[data-testid=node-context-menu]", f"{locale_tag} speed node context menu", visible=True)
    assert not dom.exists(automation, "[data-testid=node-context-save-prompt]")
    if is_zh:
        assert dom.text_of(automation, "[data-testid=node-context-metadata]") == "来源信息"
    elif is_en:
        assert dom.text_of(automation, "[data-testid=node-context-metadata]") == "Source Info"
    dom.click(automation, "[data-testid=node-context-metadata]")
    dom.wait_selector(automation, "[data-testid=viewer-metadata-panel]", f"{locale_tag} speed source info drawer", visible=True)
    dom.wait_selector(automation, "[data-testid=viewer-derivation-operation]", f"{locale_tag} speed derivation op", visible=True)
    time.sleep(0.25)

    drawer = automation.eval(
        "const panel=document.querySelector('[data-testid=viewer-metadata-panel]');"
        "const title=panel.querySelector('header span');"
        "const tr=title.getBoundingClientRect();"
        "const table=panel.querySelector('table');"
        "const tools=document.querySelector('[data-testid=viewer-stage-tools]').getBoundingClientRect();"
        "const chrome=document.querySelector('.viewer-stage-chrome').getBoundingClientRect();"
        "const paramRows=[...panel.querySelectorAll('table tbody tr')].map(r=>({testid:r.dataset.testid,text:r.textContent.trim(),val:r.querySelector('td')?.textContent?.trim()??''}));"
        "const srcRow=panel.querySelector('[data-testid=metadata-input-0]');"
        "return {aria:panel.getAttribute('aria-label'),"
        "op:document.querySelector('[data-testid=viewer-derivation-operation] strong')?.textContent?.trim()??'',"
        "caption:table?.querySelector('caption')?.textContent?.trim()??'',"
        "tableClass:table?.className??'',"
        "paramRows,"
        "srcText:srcRow?.textContent?.trim()??'',"
        "hasApply:Boolean(document.querySelector('[data-testid=viewer-apply-config]')),"
        "hasModel:Boolean(document.querySelector('[data-testid=viewer-metadata-model]')),"
        "hasCopyPrompt:Boolean(document.querySelector('[data-testid=viewer-copy-prompt]')),"
        "titleScrollWidth:title.scrollWidth,titleClientWidth:title.clientWidth,"
        "titleRect:{left:tr.left,right:tr.right,top:tr.top,bottom:tr.bottom},"
        "toolsRect:{left:tools.left,right:tools.right,top:tools.top,bottom:tools.bottom},"
        "chromeRect:{left:chrome.left,right:chrome.right,top:chrome.top,bottom:chrome.bottom},"
        "panelSw:panel.scrollWidth,panelCw:panel.clientWidth};"
    )
    if is_zh:
        assert drawer["aria"] == "来源信息", drawer
        assert drawer["op"] == "变速与倒放", drawer
        assert drawer["caption"] == "变速与倒放参数", drawer
        assert "原视频" in drawer["srcText"] and "原图" not in drawer["srcText"], drawer
    elif is_en:
        assert drawer["aria"] == "Source Info", drawer
        assert drawer["op"] == "Speed & Reverse", drawer
        assert drawer["caption"] == "Speed & Reverse Parameters", drawer
        assert "Source video" in drawer["srcText"], drawer
        assert_no_cjk(automation, "en video_speed source info drawer")
    else:
        assert drawer["aria"] and drawer["op"] and drawer["caption"], drawer
        assert_no_cjk(automation, f"{locale_tag} video_speed source info drawer")

    assert "tabular-nums" in drawer["tableClass"], drawer["tableClass"]
    assert drawer["panelSw"] <= drawer["panelCw"] + 1, drawer
    by_id = {row["testid"]: row["val"] for row in drawer["paramRows"]}
    assert list(by_id.keys()) == [
        "viewer-parameter-playback_mode",
        "viewer-parameter-speed",
        "viewer-parameter-output_duration",
        "viewer-parameter-source_duration",
        "viewer-parameter-output_size",
        "viewer-parameter-audio_track",
    ], drawer
    if expected_mode_label is not None:
        assert by_id["viewer-parameter-playback_mode"] == expected_mode_label, by_id
    else:
        assert by_id["viewer-parameter-playback_mode"], by_id
    assert by_id["viewer-parameter-speed"] == expected_speed_text, by_id
    assert DURATION_TS_RE.match(by_id["viewer-parameter-output_duration"]), by_id
    assert DURATION_TS_RE.match(by_id["viewer-parameter-source_duration"]), by_id
    assert by_id["viewer-parameter-output_size"] == expected_size_text, by_id
    if expected_audio_label is not None:
        assert by_id["viewer-parameter-audio_track"] == expected_audio_label, by_id
    else:
        assert by_id["viewer-parameter-audio_track"], by_id

    assert not drawer["hasApply"] and not drawer["hasModel"] and not drawer["hasCopyPrompt"], drawer
    assert drawer["titleScrollWidth"] <= drawer["titleClientWidth"] + 1, drawer
    assert not _rects_overlap(drawer["toolsRect"], drawer["titleRect"]), drawer
    assert not _rects_overlap(drawer["chromeRect"], drawer["titleRect"]), drawer
    assert not _rects_overlap(drawer["toolsRect"], drawer["chromeRect"]), drawer
    assert_layout_clean(automation, f"{locale_tag} video_speed source info drawer")
    if screenshot_name:
        ctx.capture_scene(automation, screenshot_name)
    dom.click(automation, "[data-testid=media-viewer] .viewer-stage-chrome button:last-child")
    dom.wait_selector(automation, "[data-testid=media-viewer]", f"{locale_tag} speed source info viewer close", absent=True)


def _viewport_transform(automation: Automation) -> str:
    return str(
        automation.eval(
            "return document.querySelector('.react-flow__viewport')?.style.transform || '';"
        )
    )


def _wait_speed_job_succeeded(automation: Automation, project_id: str, source_asset_id: str, known_ids: set[str], label: str) -> dict[str, Any]:
    return wait_until(
        lambda: next(
            (
                j
                for j in dom.mygo_call(automation, "MediaJobs.ListProjectJobs", project_id)
                if j.get("id") not in known_ids
                and j.get("operation") == "video_speed"
                and j.get("source_asset_id") == source_asset_id
                and j.get("status") == "succeeded"
            ),
            None,
        ),
        label,
        timeout=45.0,
        interval=0.1,
    )


def _verify_preview_and_long_video_guard(
    automation: Automation,
    rd: RemoteDesktopSession,
    project_id: str,
    temp_path: Path,
    tone_video_id: str,
) -> None:
    """验证实时预览（normal 原生变速与 ping_pong rAF 步进无报错）及 >60s 倒放/往返守卫切回正放恢复"""
    jobs_before = len(dom.mygo_call(automation, "MediaJobs.ListProjectJobs", project_id))

    # 1. 在带音轨短视频上验证 normal 2× 真实 playbackRate 预览与 ping_pong 2× 虚拟播放头推进
    dom.context_menu(automation, f'[data-id="{tone_video_id}"] .node-main-card')
    dom.wait_selector(automation, "[data-testid=node-context-speed-video]", "canvas speed menu item", visible=True)
    assert dom.text_of(automation, "[data-testid=node-context-speed-video]") == "变速与倒放"
    rd.click_selector(automation, "[data-testid=node-context-speed-video]")
    _wait_video_speed_modal_ready(automation, "zh 1280x860 preview modal")
    _assert_video_speed_modal_layout(automation, "zh 1280x860 speed modal (default)")

    rd.click_selector(automation, "[data-testid=video-speed-preset-200]")
    wait_for(
        automation,
        "const v=document.querySelector('[data-testid=video-speed-video]');"
        "return v&&v.playbackRate===2&&document.querySelector('[data-testid=video-speed-input]').value==='2'"
        "&&!document.querySelector('[data-testid=video-speed-confirm]').disabled;",
        "normal 2x selected and playbackRate updated",
    )
    rd.click_selector(automation, "[data-testid=video-speed-play-toggle]")
    wait_for(
        automation,
        "const v=document.querySelector('[data-testid=video-speed-video]');"
        "return Boolean(v&&!v.paused&&v.playbackRate===2&&v.currentTime>0.05"
        "&&!document.querySelector('.video-speed-stage-error'));",
        "normal 2x live preview playback advancing without error",
        timeout=8.0,
    )
    rd.click_selector(automation, "[data-testid=video-speed-play-toggle]")
    wait_for(
        automation,
        "return Boolean(document.querySelector('[data-testid=video-speed-video]')?.paused);",
        "normal 2x live preview paused",
    )

    rd.click_selector(automation, "[data-testid=video-speed-mode-ping_pong]")
    wait_for(
        automation,
        "const v=document.querySelector('[data-testid=video-speed-video]');"
        "return document.querySelector('[data-testid=video-speed-mode-ping_pong]')?.getAttribute('aria-selected')==='true'"
        "&&Boolean(v&&!v.seeking&&Math.abs(v.currentTime)<0.05);",
        "switched to ping_pong mode at start",
    )
    before_pp_time = float(
        automation.eval("return document.querySelector('[data-testid=video-speed-video]')?.currentTime ?? 0;")
    )
    rd.click_selector(automation, "[data-testid=video-speed-play-toggle]")
    wait_for(
        automation,
        "const ph=document.querySelector('[data-testid=video-speed-playhead]');"
        "const v=document.querySelector('[data-testid=video-speed-video]');"
        f"return Boolean(ph&&Number(ph.getAttribute('aria-valuenow'))>150&&v&&v.currentTime>{before_pp_time + 0.1:.3f}"
        "&&!document.querySelector('.video-speed-stage-error'));",
        "ping_pong 2x rAF preview advancing playhead and video currentTime without error",
        timeout=8.0,
    )
    rd.click_selector(automation, "[data-testid=video-speed-reset]")
    wait_for(
        automation,
        "const ph=document.querySelector('[data-testid=video-speed-playhead]');"
        "const v=document.querySelector('[data-testid=video-speed-video]');"
        "return document.querySelector('[data-testid=video-speed-mode-normal]')?.getAttribute('aria-selected')==='true'"
        "&&document.querySelector('[data-testid=video-speed-input]').value==='1'"
        "&&document.querySelector('[data-testid=video-speed-confirm]').disabled"
        "&&ph?.getAttribute('aria-valuenow')==='0'"
        "&&Boolean(v&&!v.seeking&&Math.abs(v.currentTime)<0.05);",
        "reset restores normal+1x+sync disabled state and zeroes playhead and video currentTime",
    )
    rd.press_keycode(KEY_ESC)
    dom.wait_selector(automation, "[data-testid=video-speed-modal]", "preview speed modal escaped", absent=True)

    # 2. >60s 长视频：倒放与往返显示内联警告且禁用提交，切回正放 2× 立即恢复可提交
    long_path = temp_path / "speed-long-62s.mp4"
    _make_long_silent_mp4(long_path, duration_s=62)
    long_id = dom.add_node_at(automation, "video", 560, 420)
    dom.import_node_media(automation, long_id, long_path)
    wait_for(
        automation,
        f"const v=document.querySelector('[data-id=\"{long_id}\"] video');"
        "return Boolean(v&&v.getAttribute('src')&&v.readyState>=1);",
        "long 62s video ready",
    )
    dom.context_menu(automation, f'[data-id="{long_id}"] .node-main-card')
    rd.click_selector(automation, "[data-testid=node-context-speed-video]")
    _wait_video_speed_modal_ready(automation, "62s guard modal")

    for mode_id in ("reverse", "ping_pong"):
        rd.click_selector(automation, f"[data-testid=video-speed-mode-{mode_id}]")
        wait_for(
            automation,
            "return Boolean(document.querySelector('[data-testid=video-speed-reverse-too-long]'))"
            "&&document.querySelector('[data-testid=video-speed-confirm]').disabled;",
            f"62s video blocks {mode_id}",
        )
    _assert_video_speed_modal_layout(
        automation,
        "zh 1280x860 62s reverse warning modal",
        expect_reverse_warning=True,
    )
    rd.click_selector(automation, "[data-testid=video-speed-mode-normal]")
    rd.click_selector(automation, "[data-testid=video-speed-preset-200]")
    wait_for(
        automation,
        "return !document.querySelector('[data-testid=video-speed-reverse-too-long]')"
        "&&!document.querySelector('[data-testid=video-speed-confirm]').disabled;",
        "switching 62s video back to normal 2x clears warning and enables submit",
    )
    rd.press_keycode(KEY_ESC)
    dom.wait_selector(automation, "[data-testid=video-speed-modal]", "62s guard modal closed", absent=True)
    assert len(dom.mygo_call(automation, "MediaJobs.ListProjectJobs", project_id)) == jobs_before


def _run_viewer_historical_v1_speed_flow(
    automation: Automation,
    ctx: SuiteContext,
    rd: RemoteDesktopSession,
    project_id: str,
    db_path: Path,
    media_root: Path,
    mv_video_id: str,
    v1_asset_id: str,
) -> None:
    """验证大查看器历史 V1 双入口（先关查看器不叠弹窗）及无音轨 normal 2× 输出"""
    mv_before = dom.get_node(automation, mv_video_id)
    v1_sha = sha256_hex(_lookup_asset_disk_path(db_path, media_root, v1_asset_id))
    v2_id = str(mv_before["selected_version_id"])
    v2_asset_id = str(mv_before["current_asset_id"])
    v1_id = str(node_versions(automation, mv_video_id)[0]["id"])
    known_ids = {str(j["id"]) for j in dom.mygo_call(automation, "MediaJobs.ListProjectJobs", project_id)}

    def open_v1_viewer() -> None:
        v1_thumb = f'[data-version-id="{v1_id}"] .version-thumbnail-select'
        if not dom.exists(automation, f"[data-testid=version-strip-{mv_video_id}]"):
            dom.click(automation, f"[data-testid=version-trigger-{mv_video_id}]")
            dom.wait_selector(automation, f"[data-testid=version-strip-{mv_video_id}]", "mv version strip for speed", visible=True)
        dom.wait_selector(automation, v1_thumb, "V1 thumbnail for speed", visible=True)
        dom.context_menu(automation, v1_thumb)
        dom.wait_selector(automation, "[data-testid=version-context-preview]", "version context preview", visible=True)
        dom.click(automation, "[data-testid=version-context-preview]")
        dom.wait_selector(automation, "[data-testid=media-viewer]", "viewer opened on historical V1 for speed", visible=True)

    # 1. 圆钮入口 -> 先关查看器再开 VideoSpeedModal，Escape 取消零入队
    open_v1_viewer()
    dom.wait_selector(automation, "[data-testid=viewer-speed-video-button]", "viewer speed orb", visible=True)
    rd.click_selector(automation, "[data-testid=viewer-speed-video-button]")
    dom.wait_selector(automation, "[data-testid=media-viewer]", "viewer closed before speed modal (orb)", absent=True)
    _wait_video_speed_modal_ready(automation, "viewer orb speed modal")
    rd.press_keycode(KEY_ESC)
    dom.wait_selector(automation, "[data-testid=video-speed-modal]", "orb speed modal escaped", absent=True)
    assert {str(j["id"]) for j in dom.mygo_call(automation, "MediaJobs.ListProjectJobs", project_id)} == known_ids

    # 2. 舞台右键菜单入口 -> 先关查看器再开 VideoSpeedModal -> 提交历史 V1 normal 2× sync（无音轨）
    open_v1_viewer()
    stage_rect = dom.rect_of(automation, "[data-testid=media-viewer-stage]")
    dom.context_menu(
        automation,
        "[data-testid=media-viewer-stage]",
        client_point=(stage_rect["left"] + stage_rect["width"] * 0.5, stage_rect["top"] + stage_rect["height"] * 0.45),
    )
    dom.wait_selector(automation, "[data-testid=viewer-stage-speed-video]", "viewer stage speed item", visible=True)
    rd.click_selector(automation, "[data-testid=viewer-stage-speed-video]")
    dom.wait_selector(automation, "[data-testid=media-viewer]", "viewer closed before speed modal (stage)", absent=True)
    _wait_video_speed_modal_ready(automation, "viewer stage speed modal")

    rd.click_selector(automation, "[data-testid=video-speed-preset-200]")
    wait_for(
        automation,
        "return !document.querySelector('[data-testid=video-speed-confirm]')?.disabled;",
        "historical V1 normal 2x submit enabled",
    )
    before_map = _canvas_entries_by_id(automation, project_id)
    rd.click_selector(automation, "[data-testid=video-speed-confirm]")
    dom.wait_selector(automation, "[data-testid=video-speed-modal]", "historical V1 speed modal closed", absent=True)
    dom.wait_selector(automation, "[data-testid=canvas-notice]", "speed queued notice shown", visible=True)

    job = _wait_speed_job_succeeded(automation, project_id, v1_asset_id, known_ids, "historical V1 normal 2x succeeded")
    out_id = str(job["output_node_id"])
    wait_for(
        automation,
        f"return Boolean(document.querySelector('[data-id=\"{out_id}\"]'))"
        f"&&Boolean(document.querySelector('.react-flow__edge[data-id=\"{mv_video_id}->{out_id}\"]'));",
        "historical V1 speed node and reference wire rendered",
    )
    after_map = _canvas_entries_by_id(automation, project_id)
    out_entry = after_map[out_id]
    mv_entry = after_map[mv_video_id]
    assert out_entry["node"]["name"] == f"{mv_before['name']} · 变速", out_entry["node"]["name"]
    assert out_entry["node"]["type"] == "video" and out_entry["node"]["type_locked"] is True
    assert out_entry["node"]["media"]["has_derivation"] is True and out_entry["node"]["media"]["has_metadata"] is False
    assert out_entry["x"] >= mv_entry["x"] + mv_entry["width"] - 0.5
    _assert_no_overlap_with(out_entry, list(after_map.values()), "historical V1 speed node overlap")

    mv_after = dom.get_node(automation, mv_video_id)
    assert mv_after["selected_version_id"] == v2_id and mv_after["current_asset_id"] == v2_asset_id
    assert sha256_hex(_lookup_asset_disk_path(db_path, media_root, v1_asset_id)) == v1_sha

    info = _verify_video_speed_derivation_db(
        db_path, media_root, out_id,
        expected_source_asset_id=v1_asset_id,
        expected_mode="normal",
        expected_speed_percent=200,
        expected_audio_mode="sync",
        expected_has_audio=False,
        expected_output_ms=4500,
        expected_size=(320, 180),
    )
    colors = [_sample_video_color_at(info["disk_path"], t) for t in (0.4, 2.2, 4.0)]
    assert colors == ["red", "green", "blue"], colors
    _verify_video_speed_source_info_drawer(
        automation, ctx, out_id,
        locale_tag="zh-Hans",
        expected_mode_label="正放",
        expected_speed_text="2×",
        expected_size_text="320×180",
        expected_audio_label="无音轨",
    )


def _run_reverse_and_ping_pong_media_checks(
    automation: Automation,
    ctx: SuiteContext,
    rd: RemoteDesktopSession,
    project_id: str,
    db_path: Path,
    media_root: Path,
    tone_video_id: str,
    tone_asset_id: str,
    tone_name: str,
    tone_sha: str,
    tone_before: dict[str, Any],
) -> None:
    """验收 reverse 1× sync 与 ping_pong 1.5× mute 真实磁盘帧序/音调/静音、静态镜头完成轻提示与防重叠落位"""
    tasks_before = len(dom.mygo_call(automation, "Generation.ListProjectTasks", project_id))

    # 1. reverse 1× sync（3.0s R@330 / G@660 / B@1320 -> B@1320 / G@660 / R@330）
    known_ids = {str(j["id"]) for j in dom.mygo_call(automation, "MediaJobs.ListProjectJobs", project_id)}
    dom.context_menu(automation, f'[data-id="{tone_video_id}"] .node-main-card')
    rd.click_selector(automation, "[data-testid=node-context-speed-video]")
    _wait_video_speed_modal_ready(automation, "reverse 1x modal")
    rd.click_selector(automation, "[data-testid=video-speed-mode-reverse]")
    wait_for(
        automation,
        "return !document.querySelector('[data-testid=video-speed-confirm]')?.disabled;",
        "reverse 1x submit enabled",
    )
    vp_before = _viewport_transform(automation)
    rd.click_selector(automation, "[data-testid=video-speed-confirm]")
    dom.wait_selector(automation, "[data-testid=video-speed-modal]", "reverse 1x modal closed", absent=True)

    rev_job = _wait_speed_job_succeeded(automation, project_id, tone_asset_id, known_ids, "reverse 1x sync succeeded")
    rev_id = str(rev_job["output_node_id"])
    wait_for(
        automation,
        f"return Boolean(document.querySelector('[data-id=\"{rev_id}\"]'))"
        f"&&Boolean(document.querySelector('.react-flow__edge[data-id=\"{tone_video_id}->{rev_id}\"]'))"
        f"&&document.querySelector('[data-testid=canvas-notice]')?.tagName==='BUTTON';",
        "reverse node, wire, and clickable completion notice landed",
    )
    # 静态镜头轻提示：完成瞬间镜头不自动平移，点击轻提示才选中聚焦新节点且不弹开配置面板
    assert _viewport_transform(automation) == vp_before, "completion notice must keep camera static"
    rd.click_selector(automation, "[data-testid=canvas-notice]")
    wait_for(
        automation,
        f"const sel=[...document.querySelectorAll('.react-flow__node.selected')].map(n=>n.dataset.id);"
        f"return sel.length===1&&sel[0]==={json.dumps(rev_id)};",
        "clicking speed completion notice focuses new reverse node",
    )
    assert not dom.exists(automation, "[data-testid=node-configuration-dock]")

    after_rev = _canvas_entries_by_id(automation, project_id)
    rev_entry = after_rev[rev_id]
    src_entry = after_rev[tone_video_id]
    assert rev_entry["node"]["name"] == f"{tone_name} · 倒放", rev_entry["node"]["name"]
    assert rev_entry["node"]["media"]["has_derivation"] is True and rev_entry["node"]["media"]["has_metadata"] is False
    assert rev_entry["x"] >= src_entry["x"] + src_entry["width"] - 0.5
    _assert_no_overlap_with(rev_entry, list(after_rev.values()), "reverse node overlap")

    rev_info = _verify_video_speed_derivation_db(
        db_path, media_root, rev_id,
        expected_source_asset_id=tone_asset_id,
        expected_mode="reverse",
        expected_speed_percent=100,
        expected_audio_mode="sync",
        expected_has_audio=True,
        expected_output_ms=3000,
        expected_size=(320, 180),
    )
    rev_colors = [_sample_video_color_at(rev_info["disk_path"], t) for t in (0.3, 1.5, 2.7)]
    assert rev_colors == ["blue", "green", "red"], rev_colors
    rev_pcm = _decode_audio_to_pcm(rev_info["disk_path"], sample_rate=16000)
    rev_freqs = [
        _dominant_freq_hz(rev_pcm, start_s=0.25, end_s=0.75),
        _dominant_freq_hz(rev_pcm, start_s=1.25, end_s=1.75),
        _dominant_freq_hz(rev_pcm, start_s=2.25, end_s=2.75),
    ]
    assert rev_freqs == [1320.0, 660.0, 330.0], rev_freqs

    dom.click(automation, "[data-testid=zoom-fit]")
    dom.wait_viewport_stable(automation, "fit after speed completion notice focus")

    _verify_video_speed_source_info_drawer(
        automation, ctx, rev_id,
        locale_tag="zh-Hans",
        expected_mode_label="倒放",
        expected_speed_text="1×",
        expected_size_text="320×180",
        expected_audio_label="同步处理",
        screenshot_name="video-editing-13-speed-source-info.png",
    )

    # 2. ping_pong 1.5× mute（3.0s -> 4.0s R/G/B/B/G/R，无音轨）
    known_ids.add(str(rev_job["id"]))
    dom.context_menu(automation, f'[data-id="{tone_video_id}"] .node-main-card')
    rd.click_selector(automation, "[data-testid=node-context-speed-video]")
    _wait_video_speed_modal_ready(automation, "ping_pong 1.5x mute modal")
    rd.click_selector(automation, "[data-testid=video-speed-mode-ping_pong]")
    rd.click_selector(automation, "[data-testid=video-speed-preset-150]")
    rd.click_selector(automation, "[data-testid=video-speed-audio-mute]")
    wait_for(
        automation,
        "return document.querySelector('[data-testid=video-speed-mode-ping_pong]')?.getAttribute('aria-selected')==='true'"
        "&&document.querySelector('[data-testid=video-speed-audio-mute]')?.getAttribute('aria-selected')==='true'"
        "&&document.querySelector('[data-testid=video-speed-input]').value==='1.5'"
        "&&!document.querySelector('[data-testid=video-speed-confirm]').disabled;",
        "ping_pong 1.5x mute configured",
    )
    _assert_video_speed_modal_layout(automation, "zh 1280x860 ping_pong 1.5x modal")
    ctx.capture_scene(automation, "video-editing-11-speed-modal.png")

    rd.click_selector(automation, "[data-testid=video-speed-confirm]")
    dom.wait_selector(automation, "[data-testid=video-speed-modal]", "ping_pong modal closed", absent=True)

    pp_job = _wait_speed_job_succeeded(automation, project_id, tone_asset_id, known_ids, "ping_pong 1.5x mute succeeded")
    pp_id = str(pp_job["output_node_id"])
    wait_for(
        automation,
        f"return Boolean(document.querySelector('[data-id=\"{pp_id}\"]'))"
        f"&&Boolean(document.querySelector('.react-flow__edge[data-id=\"{tone_video_id}->{pp_id}\"]'));",
        "ping_pong node and reference wire rendered",
    )
    after_pp = _canvas_entries_by_id(automation, project_id)
    pp_entry = after_pp[pp_id]
    assert pp_entry["node"]["name"] == f"{tone_name} · 往返", pp_entry["node"]["name"]
    assert pp_entry["x"] >= src_entry["x"] + src_entry["width"] - 0.5
    _assert_no_overlap_with(pp_entry, list(after_pp.values()), "ping_pong node collision avoidance")

    pp_info = _verify_video_speed_derivation_db(
        db_path, media_root, pp_id,
        expected_source_asset_id=tone_asset_id,
        expected_mode="ping_pong",
        expected_speed_percent=150,
        expected_audio_mode="mute",
        expected_has_audio=False,
        expected_output_ms=4000,
        expected_size=(320, 180),
    )
    pp_colors = [_sample_video_color_at(pp_info["disk_path"], t) for t in (0.3, 1.0, 1.65, 2.35, 3.0, 3.7)]
    assert pp_colors == ["red", "green", "blue", "blue", "green", "red"], pp_colors

    _verify_video_speed_source_info_drawer(
        automation, ctx, pp_id,
        locale_tag="zh-Hans",
        expected_mode_label="往返循环",
        expected_speed_text="1.5×",
        expected_size_text="320×180",
        expected_audio_label="已静音",
    )

    # 校验源视频节点、磁盘文件 SHA-256 与云端任务数零变动
    tone_after = dom.get_node(automation, tone_video_id)
    for key in ("current_asset_id", "selected_version_id", "version_count", "node_references"):
        assert tone_after[key] == tone_before[key], (key, tone_before[key], tone_after[key])
    assert sha256_hex(_lookup_asset_disk_path(db_path, media_root, tone_asset_id)) == tone_sha
    assert len(dom.mygo_call(automation, "Generation.ListProjectTasks", project_id)) == tasks_before


def _run_speed_progress_cancel_and_redo_flow(
    automation: Automation,
    ctx: SuiteContext,
    rd: RemoteDesktopSession,
    project_id: str,
    db_path: Path,
    media_root: Path,
    temp_path: Path,
    move_target_id: str,
) -> None:
    """验收顶栏 TaskListPopover 实时进度、取消零残留，以及撤销后异步 normal 0.5× 落盘不清空重做栈"""
    cancel_src = temp_path / "stress-audio-720p.mp4"
    if not cancel_src.exists():
        _make_transcode_stress_mp4(cancel_src, duration_s=45)
    redo_src = temp_path / "speed-redo-720p.mp4"
    _make_transcode_stress_mp4(redo_src, duration_s=10)

    cancel_video_id = dom.add_node_at(automation, "video", 200, 720)
    cancel_asset_id = dom.import_node_media(automation, cancel_video_id, cancel_src)
    wait_for(
        automation,
        f"const v=document.querySelector('[data-id=\"{cancel_video_id}\"] video');"
        "return Boolean(v&&v.getAttribute('src')&&v.readyState>=1);",
        "speed cancel stress video ready",
    )
    dom.click(automation, "[data-testid=zoom-fit]")
    dom.wait_viewport_stable(automation, "fit before speed cancel stress")
    media_jobs_tmp = db_path.parent / "tmp" / "media-jobs"
    blobs_before = _blobs_count(db_path)
    nodes_before = len(_canvas_entries_by_id(automation, project_id))

    # 1. 提交长时 normal 0.5× 任务 -> 观察活跃计数与实时百分比进度 -> 显式取消 -> 零残留
    known_ids = {str(j["id"]) for j in dom.mygo_call(automation, "MediaJobs.ListProjectJobs", project_id)}
    dom.context_menu(automation, f'[data-id="{cancel_video_id}"] .node-main-card')
    rd.click_selector(automation, "[data-testid=node-context-speed-video]")
    _wait_video_speed_modal_ready(automation, "speed cancel modal")
    rd.click_selector(automation, "[data-testid=video-speed-preset-50]")
    wait_for(
        automation,
        "return !document.querySelector('[data-testid=video-speed-confirm]')?.disabled;",
        "speed cancel submit enabled",
    )
    rd.click_selector(automation, "[data-testid=video-speed-confirm]")
    dom.wait_selector(automation, "[data-testid=video-speed-modal]", "speed cancel modal closed", absent=True)

    assert automation.eval(
        f"return document.querySelector('[data-id=\"{cancel_video_id}\"] .canvas-node')?.dataset.taskLocked!=='true';"
    ), "video_speed job must not lock source video node"

    _open_task_list(automation, rd)
    dom.wait_selector(automation, "[data-testid=task-summary-active]", "speed active summary badge", visible=True)
    cancel_job = wait_until(
        lambda: next(
            (
                j
                for j in dom.mygo_call(automation, "MediaJobs.ListProjectJobs", project_id)
                if j.get("id") not in known_ids
                and j.get("operation") == "video_speed"
                and j.get("source_asset_id") == cancel_asset_id
                and j.get("status") == "running"
                and float(j.get("progress", 0)) > 0
            ),
            None,
        ),
        "video_speed running with real progress > 0",
        timeout=15.0,
        interval=0.08,
    )
    cancel_job_id = str(cancel_job["id"])
    card_sel = f'[data-testid="local-job-item-{cancel_job_id}"]'
    dom.wait_selector(automation, card_sel, "running video_speed job card", visible=True)
    assert dom.text_of(automation, f"{card_sel} [data-testid=task-item-operation]") == "变速与倒放"
    progress_val = wait_until(
        lambda: automation.eval(
            f"const c=document.querySelector({json.dumps(card_sel)});"
            "if(!c||c.dataset.jobStatus!=='running')return null;"
            "const bar=c.querySelector('[role=progressbar]');"
            "const v=Number(bar?.getAttribute('aria-valuenow'));"
            "const chip=c.textContent||'';"
            "return (Number.isFinite(v)&&v>=1&&v<=99&&chip.includes('%'))?{v,chip}:null;"
        ),
        "video_speed progress badge updating",
        timeout=10.0,
        interval=0.08,
    )
    assert 1 <= progress_val["v"] <= 99, progress_val
    chip_text = automation.eval(
        f"const c=document.querySelector({json.dumps(card_sel)});"
        "const chips=[...c.querySelectorAll('span')].map(s=>s.textContent.trim());"
        "return chips.find(t=>t.startsWith('处理中 ·'))||'';"
    )
    assert RUNNING_PROGRESS_ZH_RE.match(chip_text), (chip_text, progress_val)
    _assert_task_list_popover_layout(automation, "zh 1280x860 task list video_speed running")
    ctx.capture_scene(automation, "video-editing-12-speed-task-running.png")

    rd.click_selector(automation, f'[data-testid="local-job-cancel-{cancel_job_id}"]')
    _wait_local_job(automation, project_id, cancel_job_id, lambda j: j.get("status") == "cancelled", "video_speed cancelled")
    dom.wait_selector(automation, "[data-testid=task-summary-active]", "active summary cleared after speed cancel", absent=True)
    leftover = list(media_jobs_tmp.iterdir()) if media_jobs_tmp.exists() else []
    assert leftover == [], f"expected zero leftover temp entries after video_speed cancel, got {leftover}"
    assert len(_canvas_entries_by_id(automation, project_id)) == nodes_before
    assert _blobs_count(db_path) == blobs_before
    _close_task_list(automation, rd)

    # 2. 撤销 move_nodes 后等待后台 normal 0.5× sync 落盘，验证不清空重做栈且新节点/连线完好
    redo_video_id = dom.add_node_at(automation, "video", 560, 720)
    redo_asset_id = dom.import_node_media(automation, redo_video_id, redo_src)
    wait_for(
        automation,
        f"const v=document.querySelector('[data-id=\"{redo_video_id}\"] video');"
        "return Boolean(v&&v.getAttribute('src')&&v.readyState>=1);",
        "speed redo stress video ready",
    )
    before_move = _canvas_entries_by_id(automation, project_id)[move_target_id]
    moved_x = before_move["x"] + 80
    moved_y = before_move["y"] + 40
    dom.mygo_call(
        automation,
        "Projects.UpdateNodePositions",
        project_id,
        [{"id": move_target_id, "x": moved_x, "y": moved_y, "z_index": before_move["z_index"] + 1}],
    )
    dom.flush_pending(automation)
    wait_for(
        automation,
        f"const m=new DOMMatrixReadOnly(getComputedStyle(document.querySelector('[data-id=\"{move_target_id}\"]')).transform);"
        f"return Math.abs(m.m41-{moved_x})<0.5&&Math.abs(m.m42-{moved_y})<0.5;",
        "helper node moved before undo+video_speed test",
    )

    known_ids.add(cancel_job_id)
    dom.context_menu(automation, f'[data-id="{redo_video_id}"] .node-main-card')
    rd.click_selector(automation, "[data-testid=node-context-speed-video]")
    _wait_video_speed_modal_ready(automation, "undo preservation speed modal")
    rd.click_selector(automation, "[data-testid=video-speed-preset-50]")
    wait_for(
        automation,
        "return !document.querySelector('[data-testid=video-speed-confirm]')?.disabled;",
        "undo test speed submit enabled",
    )
    rd.click_selector(automation, "[data-testid=video-speed-confirm]")
    dom.wait_selector(automation, "[data-testid=video-speed-modal]", "undo test speed modal closed", absent=True)

    wait_until(
        lambda: next(
            (
                j
                for j in dom.mygo_call(automation, "MediaJobs.ListProjectJobs", project_id)
                if j.get("id") not in known_ids
                and j.get("operation") == "video_speed"
                and j.get("source_asset_id") == redo_asset_id
                and j.get("status") in ("queued", "running", "archiving")
            ),
            None,
        ),
        "redo test video_speed active before undo",
        timeout=10.0,
        interval=0.05,
    )
    _ensure_focus(automation, rd)
    rd.press_keycode(KEY_Z, ctrl=True)
    wait_for(
        automation,
        f"const s=await window.mygo.call('Undo.State',{json.dumps(project_id)});"
        "return s.can_redo===true&&s.next_redo_kind==='move_nodes';",
        "move_nodes pushed to redo stack while video_speed active",
    )

    redo_job = _wait_speed_job_succeeded(automation, project_id, redo_asset_id, known_ids, "normal 0.5x sync succeeded")
    redo_out_id = str(redo_job["output_node_id"])
    wait_for(
        automation,
        f"return Boolean(document.querySelector('[data-id=\"{redo_out_id}\"]'))"
        f"&&Boolean(document.querySelector('.react-flow__edge[data-id=\"{redo_video_id}->{redo_out_id}\"]'));",
        "normal 0.5x node and reference wire landed",
    )
    undo_state = dom.mygo_call(automation, "Undo.State", project_id)
    assert undo_state["can_redo"] is True and undo_state["next_redo_kind"] == "move_nodes", undo_state

    _ensure_focus(automation, rd)
    rd.press_keycode(KEY_Z, ctrl=True, shift=True)
    wait_for(
        automation,
        f"const m=new DOMMatrixReadOnly(getComputedStyle(document.querySelector('[data-id=\"{move_target_id}\"]')).transform);"
        f"return Math.abs(m.m41-{moved_x})<0.5&&Math.abs(m.m42-{moved_y})<0.5;",
        "redo restored moved helper node after async video_speed commit",
    )
    assert dom.exists(automation, f'[data-id="{redo_out_id}"]')
    assert dom.exists(automation, f'.react-flow__edge[data-id="{redo_video_id}->{redo_out_id}"]')
    leftover_after = list(media_jobs_tmp.iterdir()) if media_jobs_tmp.exists() else []
    assert leftover_after == [], f"expected zero leftover temp entries after video_speed completion, got {leftover_after}"

    _verify_video_speed_derivation_db(
        db_path, media_root, redo_out_id,
        expected_source_asset_id=redo_asset_id,
        expected_mode="normal",
        expected_speed_percent=50,
        expected_audio_mode="sync",
        expected_has_audio=True,
        expected_output_ms=20000,
        duration_tolerance_ms=400,
        expected_size=(1280, 720),
    )


def run_video_speed_flow(
    automation: Automation,
    ctx: SuiteContext,
    rd: RemoteDesktopSession,
    project_id: str,
    db_path: Path,
    media_root: Path,
    temp_path: Path,
    mv_video_id: str,
    v1_asset_id: str,
    move_target_id: str,
) -> None:
    """运行域 11 video_speed 完整桌面闭环（双入口、预览、>60s 守卫、取消零残留、完成产物校验与重做栈保护）"""
    # 1. 空视频节点右键不展示入口
    empty_vid = dom.add_node_at(automation, "video", 200, 720)
    dom.context_menu(automation, f'[data-id="{empty_vid}"] .node-main-card')
    dom.wait_selector(automation, "[data-testid=node-context-menu]", "empty video context menu", visible=True)
    assert not dom.exists(automation, "[data-testid=node-context-speed-video]")
    rd.press_keycode(KEY_ESC)
    dom.wait_selector(automation, "[data-testid=node-context-menu]", "empty video context menu closed", absent=True)

    tone_path = temp_path / "speed-tone-color.mp4"
    tone_bytes = _make_av_tone_color_mp4(
        tone_path,
        [("red", 1.0, 330.0), ("green", 1.0, 660.0), ("blue", 1.0, 1320.0)],
    )
    tone_sha = sha256_hex(tone_bytes)
    tone_asset_id = dom.import_node_media(automation, empty_vid, tone_path)
    wait_for(
        automation,
        f"const v=document.querySelector('[data-id=\"{empty_vid}\"] video');"
        "return Boolean(v&&v.getAttribute('src')&&v.readyState>=1);",
        "speed tone-color video ready",
    )
    tone_before = dom.get_node(automation, empty_vid)
    tone_name = str(tone_before["name"])

    _verify_preview_and_long_video_guard(automation, rd, project_id, temp_path, empty_vid)
    _run_viewer_historical_v1_speed_flow(
        automation, ctx, rd, project_id, db_path, media_root, mv_video_id, v1_asset_id,
    )
    _run_reverse_and_ping_pong_media_checks(
        automation, ctx, rd, project_id, db_path, media_root,
        empty_vid, tone_asset_id, tone_name, tone_sha, tone_before,
    )
    _run_speed_progress_cancel_and_redo_flow(
        automation, ctx, rd, project_id, db_path, media_root, temp_path, move_target_id,
    )


def run_narrow_locale_video_speed_flow(
    automation: Automation,
    env: dict[str, str],
    ctx: SuiteContext,
    temp_path: Path,
    db_path: Path,
    *,
    locale_tag: str,
    quit_after: bool = True,
) -> None:
    """在 860×560 窄视口验收 zh-Hans / en / en-XA 下 VideoSpeedModal、TaskListPopover 与来源信息抽屉无裁切无重叠"""
    is_zh = locale_tag == "zh-Hans"
    is_en = locale_tag == "en"
    if is_zh:
        menu_file, menu_quit = "文件", "退出 Kurobako"
    elif is_en:
        menu_file, menu_quit = "File", "Quit Kurobako"
    else:
        menu_file, menu_quit = EN_XA_MENU_FILE, EN_XA_MENU_QUIT

    project_id = dom.create_project(automation, f"Video Speed Narrow {locale_tag}")
    dom.wait_selector(automation, "[data-testid=toolbar-add]", "narrow speed canvas toolbar ready")

    stress_path = temp_path / f"narrow-speed-stress-{locale_tag}.mp4"
    short_path = temp_path / f"narrow-speed-short-{locale_tag}.mp4"
    _make_transcode_stress_mp4(stress_path, duration_s=45)
    _make_av_tone_color_mp4(short_path, [("red", 1.0, 330.0), ("green", 1.0, 660.0)])
    media_root = temp_path / "config" / "Kurobako" / "media"
    media_jobs_tmp = db_path.parent / "tmp" / "media-jobs"

    stress_id = dom.add_node_at(automation, "video", 180, 180)
    stress_asset_id = dom.import_node_media(automation, stress_id, stress_path)
    wait_for(
        automation,
        f"const v=document.querySelector('[data-id=\"{stress_id}\"] video');"
        "return Boolean(v&&v.getAttribute('src')&&v.readyState>=1);",
        f"{locale_tag} narrow speed stress video ready",
    )

    with RemoteDesktopSession(env) as rd:
        _ensure_focus(automation, rd)
        # 1. 打开 VideoSpeedModal 校验 860×560 窄视口布局与文案
        dom.context_menu(automation, f'[data-id="{stress_id}"] .node-main-card')
        dom.wait_selector(automation, "[data-testid=node-context-speed-video]", f"{locale_tag} speed menu", visible=True)
        if is_zh:
            assert dom.text_of(automation, "[data-testid=node-context-speed-video]") == "变速与倒放"
        elif is_en:
            assert dom.text_of(automation, "[data-testid=node-context-speed-video]") == "Speed & Reverse"
        rd.click_selector(automation, "[data-testid=node-context-speed-video]")
        _wait_video_speed_modal_ready(automation, f"{locale_tag} 860x560 speed modal")
        _assert_video_speed_modal_layout(
            automation, f"{locale_tag} 860x560 speed modal", check_no_cjk=not is_zh,
        )
        if is_en:
            ctx.capture_scene(automation, "video-editing-14-narrow-en-speed-modal.png")

        # 2. 提交长时 normal 0.5× -> 860×560 TaskListPopover 实时进度零裁切 -> 取消零残留
        rd.click_selector(automation, "[data-testid=video-speed-preset-50]")
        wait_for(
            automation,
            "return !document.querySelector('[data-testid=video-speed-confirm]')?.disabled;",
            f"{locale_tag} narrow speed submit enabled",
        )
        rd.click_selector(automation, "[data-testid=video-speed-confirm]")
        dom.wait_selector(automation, "[data-testid=video-speed-modal]", f"{locale_tag} narrow speed modal closed", absent=True)

        _open_task_list(automation, rd)
        running_job = wait_until(
            lambda: next(
                (
                    j
                    for j in dom.mygo_call(automation, "MediaJobs.ListProjectJobs", project_id)
                    if j.get("operation") == "video_speed"
                    and j.get("source_asset_id") == stress_asset_id
                    and j.get("status") == "running"
                    and float(j.get("progress", 0)) > 0
                ),
                None,
            ),
            f"{locale_tag} narrow video_speed running",
            timeout=15.0,
            interval=0.08,
        )
        running_id = str(running_job["id"])
        card_sel = f'[data-testid="local-job-item-{running_id}"]'
        dom.wait_selector(automation, card_sel, f"{locale_tag} narrow speed running card", visible=True)
        if is_zh:
            assert dom.text_of(automation, f"{card_sel} [data-testid=task-item-operation]") == "变速与倒放"
        elif is_en:
            assert dom.text_of(automation, f"{card_sel} [data-testid=task-item-operation]") == "Speed & Reverse"
        pct_text = wait_until(
            lambda: automation.eval(
                f"const c=document.querySelector({json.dumps(card_sel)});"
                "if(!c)return null;"
                "const match=[...c.querySelectorAll('span')].filter(s=>s.children.length===0)"
                ".map(s=>s.textContent.trim()).find(t=>t.includes('%'));"
                "return match||null;"
            ),
            f"{locale_tag} narrow speed progress chip",
            timeout=10.0,
            interval=0.08,
        )
        if is_zh:
            assert RUNNING_PROGRESS_ZH_RE.match(pct_text), pct_text
        elif is_en:
            assert RUNNING_PROGRESS_EN_RE.match(pct_text), pct_text
        else:
            assert "%" in pct_text, pct_text
        _assert_task_list_popover_layout(
            automation, f"{locale_tag} 860x560 task list video_speed running", check_no_cjk=not is_zh,
        )

        rd.click_selector(automation, f'[data-testid="local-job-cancel-{running_id}"]')
        _wait_local_job(automation, project_id, running_id, lambda j: j.get("status") == "cancelled", f"{locale_tag} narrow speed cancelled")
        leftover = list(media_jobs_tmp.iterdir()) if media_jobs_tmp.exists() else []
        assert leftover == [], f"expected zero leftover temp entries after narrow speed cancel, got {leftover}"
        _close_task_list(automation, rd)

        # 3. 窄视口完成一段短倒放并核验冻结命名与 MediaViewer 来源信息抽屉零裁切重叠
        short_id = dom.add_node_at(automation, "video", 460, 180)
        short_asset_id = dom.import_node_media(automation, short_id, short_path)
        short_name = str(dom.get_node(automation, short_id)["name"])
        wait_for(
            automation,
            f"const v=document.querySelector('[data-id=\"{short_id}\"] video');"
            "return Boolean(v&&v.getAttribute('src')&&v.readyState>=1);",
            f"{locale_tag} narrow short speed video ready",
        )
        dom.context_menu(automation, f'[data-id="{short_id}"] .node-main-card')
        rd.click_selector(automation, "[data-testid=node-context-speed-video]")
        _wait_video_speed_modal_ready(automation, f"{locale_tag} narrow short speed modal")
        rd.click_selector(automation, "[data-testid=video-speed-mode-reverse]")
        rd.click_selector(automation, "[data-testid=video-speed-audio-mute]")
        wait_for(
            automation,
            "return !document.querySelector('[data-testid=video-speed-confirm]')?.disabled;",
            f"{locale_tag} narrow short speed submit enabled",
        )
        rd.click_selector(automation, "[data-testid=video-speed-confirm]")
        dom.wait_selector(automation, "[data-testid=video-speed-modal]", f"{locale_tag} narrow short speed modal closed", absent=True)
        short_job = _wait_speed_job_succeeded(
            automation, project_id, short_asset_id, {running_id}, f"{locale_tag} narrow short speed succeeded",
        )
        out_id = str(short_job["output_node_id"])
        wait_for(
            automation,
            f"return Boolean(document.querySelector('[data-id=\"{out_id}\"]'));",
            f"{locale_tag} narrow speed output node rendered",
        )
        out_node = dom.get_node(automation, out_id)
        if is_zh:
            assert out_node["name"] == f"{short_name} · 倒放", (out_node["name"], short_name)
        elif is_en:
            assert out_node["name"] == f"{short_name} · Reverse", (out_node["name"], short_name)
        else:
            assert short_name in out_node["name"] and out_node["name"] != short_name, out_node["name"]

        _verify_video_speed_derivation_db(
            db_path, media_root, out_id,
            expected_source_asset_id=short_asset_id,
            expected_mode="reverse",
            expected_speed_percent=100,
            expected_audio_mode="mute",
            expected_has_audio=False,
            expected_output_ms=2000,
            expected_size=(320, 180),
        )
        dom.click(automation, "[data-testid=zoom-fit]")
        dom.wait_viewport_stable(automation, f"fit before {locale_tag} narrow speed source info")
        _verify_video_speed_source_info_drawer(
            automation, ctx, out_id,
            locale_tag=locale_tag,
            expected_mode_label="倒放" if is_zh else ("Reverse" if is_en else None),
            expected_speed_text="1×",
            expected_size_text="320×180",
            expected_audio_label="已静音" if is_zh else ("Muted" if is_en else None),
        )

        dom.flush_pending(automation)
        if quit_after:
            automation.menu(menu_file, menu_quit)
