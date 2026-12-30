"""音频淡入淡出代表性 E2E 闭环（由 video_editing 套件调用）"""

from __future__ import annotations

import json
import math
from pathlib import Path
import re
import struct
from typing import Any

from e2e import dom
from e2e.harness import Automation, SuiteContext, wait_for, wait_until
from e2e.i18n_checks import assert_layout_clean
from e2e.media_editor_helpers import (
    assert_no_overlap_with,
    canvas_entries_by_id,
    decode_audio_to_pcm,
    list_cloud_tasks,
    list_project_tasks,
    lookup_asset_disk_path,
    lookup_node_asset_disk_info,
    open_task_list,
)
from e2e.media_fixtures import sha256_hex, write_wav
from e2e.remote_desktop import KEY_ESC, RemoteDesktopSession

FADE_ARCHIVE_RE = re.compile(
    r"-fade-in\d{2}m\d{2}s\d{3}ms-out\d{2}m\d{2}s\d{3}ms\.(wav|mp3|flac|ogg)$"
)


def _pcm_rms(
    raw_s16le: bytes,
    *,
    start_s: float = 0.0,
    end_s: float | None = None,
    sample_rate: int = 16000,
    channels: int = 1,
) -> float:
    frame_bytes = 2 * channels
    total_frames = len(raw_s16le) // frame_bytes
    start_frame = max(0, min(total_frames, int(start_s * sample_rate)))
    end_frame = total_frames if end_s is None else max(start_frame, min(total_frames, int(end_s * sample_rate)))
    if end_frame <= start_frame:
        raise AssertionError(
            f"empty PCM window [{start_s}, {end_s}] for total_frames={total_frames} sr={sample_rate} ch={channels}"
        )
    chunk = raw_s16le[start_frame * frame_bytes : end_frame * frame_bytes]
    samples = struct.unpack(f"<{len(chunk) // 2}h", chunk)
    mean_sq = sum(sample * sample for sample in samples) / len(samples)
    return math.sqrt(mean_sq) / 32768.0


def _wait_audio_fade_modal_ready(automation: Automation, label: str) -> None:
    dom.wait_selector(automation, "[data-testid=audio-fade-modal]", f"{label} modal open", visible=True)
    wait_for(
        automation,
        "const a=document.querySelector('[data-testid=audio-fade-audio]');"
        "return Boolean(a&&a.readyState>=1&&Number.isFinite(a.duration)&&a.duration>0);",
        f"{label} audio metadata ready",
        timeout=15.0,
    )
    wait_for(
        automation,
        "return Boolean(document.querySelector('[data-testid=audio-fade-waveform][data-ready=true]'));",
        f"{label} waveform rendered",
        timeout=15.0,
    )
    wait_for(
        automation,
        "const btn=document.querySelector('[data-testid=audio-fade-confirm]');"
        "const inpIn=document.querySelector('[data-testid=audio-fade-in-input]');"
        "const inpOut=document.querySelector('[data-testid=audio-fade-out-input]');"
        "return Boolean(btn&&btn.disabled&&inpIn&&inpIn.value==='0'&&inpOut&&inpOut.value==='0');",
        f"{label} initial unchanged disabled state",
    )


def _verify_audio_fade_derivation_db(
    db_path: Path,
    media_root: Path,
    out_node_id: str,
    *,
    expected_source_asset_id: str,
    expected_fade_in_ms: int,
    expected_fade_out_ms: int,
    expected_format: str,
    expected_mime: str,
) -> dict[str, Any]:
    info = lookup_node_asset_disk_info(db_path, media_root, out_node_id)
    assert info["mime_type"] == expected_mime, info
    assert info["asset_kind"] == "audio", info
    assert info["operation"] == "audio_fade", info
    assert info["input_kind"] == "audio" and info["input_role"] == "source", info
    assert info["input_asset_id"] == expected_source_asset_id, info
    assert FADE_ARCHIVE_RE.search(str(info["asset_name"])), info["asset_name"]
    assert str(info["asset_name"]).endswith(f".{expected_format}"), info["asset_name"]
    params = json.loads(info["params_json"])
    assert params["fade_in_ms"] == expected_fade_in_ms, params
    assert params["fade_out_ms"] == expected_fade_out_ms, params
    assert params["curve"] == "tri", params
    assert params["output_format"] == expected_format, params
    assert params["source_duration_ms"] >= expected_fade_in_ms + expected_fade_out_ms, params
    assert params["output_duration_ms"] > 0, params
    assert info["disk_path"].is_file() and info["disk_path"].stat().st_size > 0, info["disk_path"]
    info["params"] = params
    return info


def _verify_live_fade_gain_ramp(
    automation: Automation,
    rd: RemoteDesktopSession,
) -> dict[str, float]:
    """精简核验起播前零增益与起播/中段 audio.volume 增益上升（不等待整段 6s 播完）"""
    pre_vol = float(automation.eval("return document.querySelector('[data-testid=audio-fade-audio]').volume;"))
    assert pre_vol < 0.01, f"expected near-zero gain at t=0 with fade-in enabled, got {pre_vol}"

    automation.eval(
        "(()=>{const a=document.querySelector('[data-testid=audio-fade-audio]');"
        "if(!a)throw new Error('missing audio-fade-audio');"
        "const samples=[];let stop=false;window.__e2eFadeSamples=samples;window.__e2eStopFadeSampler=()=>{stop=true;};"
        "const tick=()=>{if(stop)return;if(!a.paused)samples.push({t:a.currentTime,v:a.volume});requestAnimationFrame(tick);};"
        "requestAnimationFrame(tick);return true;})()"
    )
    try:
        rd.click_selector(automation, "[data-testid=audio-fade-play-toggle]")
        wait_for(
            automation,
            "const a=document.querySelector('[data-testid=audio-fade-audio]');"
            "return Boolean(a&&!a.paused&&a.currentTime>=2.25);",
            "audio fade audition reached mid sustain",
            timeout=8.0,
            interval=0.05,
        )
        rd.click_selector(automation, "[data-testid=audio-fade-play-toggle]")
        wait_for(
            automation,
            "return Boolean(document.querySelector('[data-testid=audio-fade-audio]')?.paused);",
            "audio fade audition paused",
        )
        samples = automation.eval("return window.__e2eFadeSamples??[];")
    finally:
        automation.eval("window.__e2eStopFadeSampler?.();delete window.__e2eFadeSamples;delete window.__e2eStopFadeSampler;return true;")

    def avg_in(lo: float, hi: float) -> float:
        vals = [float(s["v"]) for s in samples if lo <= float(s["t"]) <= hi]
        assert vals, (lo, hi, samples[:10], samples[-10:])
        return sum(vals) / len(vals)

    in_early = avg_in(0.05, 0.70)
    mid = avg_in(1.95, 2.60)
    metrics = {"pre_vol": round(pre_vol, 5), "in_early": round(in_early, 5), "mid": round(mid, 5)}
    print(f"audio_fade live gain ramp: {metrics}")
    assert mid > 0.1 and in_early < mid * 0.45, f"expected rising fade-in gain, got {metrics}"
    return metrics


def _assert_disk_fade_rms(src_path: Path, out_path: Path) -> dict[str, float]:
    """轻量校验导出 WAV 开头/中段/结尾 3 段 RMS 符合淡入淡出参数"""
    src_pcm = decode_audio_to_pcm(src_path, sample_rate=16000)
    out_pcm = decode_audio_to_pcm(out_path, sample_rate=16000)
    src_mid = _pcm_rms(src_pcm, start_s=2.5, end_s=3.5)
    start_rms = _pcm_rms(out_pcm, start_s=0.0, end_s=0.5)
    mid_rms = _pcm_rms(out_pcm, start_s=2.5, end_s=3.5)
    end_rms = _pcm_rms(out_pcm, start_s=5.5, end_s=6.0)
    metrics = {
        "src_mid": round(src_mid, 5),
        "start": round(start_rms, 5),
        "mid": round(mid_rms, 5),
        "end": round(end_rms, 5),
    }
    print(f"audio_fade disk decoded RMS: {metrics}")
    assert abs(mid_rms - src_mid) / max(src_mid, 1e-6) < 0.05, metrics
    assert start_rms < mid_rms * 0.25 and end_rms < mid_rms * 0.25, metrics
    return metrics


def _assert_audio_node_default_size(automation: Automation, node_id: str, entry: dict[str, Any]) -> None:
    assert abs(float(entry["width"]) - 224) < 0.5, entry
    assert abs(float(entry["height"]) - 64) < 0.5, entry
    card_geom = automation.eval(
        f"const c=document.querySelector('[data-id=\"{node_id}\"] .audio-node-card');"
        "if(!c)return null;"
        "const cs=getComputedStyle(c);"
        "return {w:parseFloat(cs.width),h:parseFloat(cs.height)};"
    )
    assert card_geom is not None, node_id
    assert abs(card_geom["w"] - 224) < 1.0 and abs(card_geom["h"] - 64) < 1.0, card_geom


def run_audio_fade_flow(
    automation: Automation,
    ctx: SuiteContext,
    rd: RemoteDesktopSession,
    project_id: str,
    db_path: Path,
    media_root: Path,
    temp_path: Path,
) -> str:
    """验收音频大查看器双入口（含 Escape 还原）、起播/中段试听增益、WAV 导出落盘与 3 段 RMS 一致性"""
    tone_path = temp_path / "fade-constant-tone.wav"
    write_wav(tone_path, frequency=440.0, duration_ms=6000, sample_rate=48000)

    # 1. 空音频节点右键不展示入口，导入后展示入口
    audio_id = dom.add_node_at(automation, "audio", 200, 260)
    dom.context_menu(automation, f'[data-id="{audio_id}"] .node-main-card')
    dom.wait_selector(automation, "[data-testid=node-context-menu]", "empty audio context menu", visible=True)
    assert not dom.exists(automation, "[data-testid=node-context-fade-audio]")
    rd.press_keycode(KEY_ESC)
    dom.wait_selector(automation, "[data-testid=node-context-menu]", "empty audio context menu closed", absent=True)

    src_asset_id = dom.import_node_media(automation, audio_id, tone_path)
    wait_for(
        automation,
        f"const a=document.querySelector('[data-id=\"{audio_id}\"] audio');"
        "return Boolean(a&&a.getAttribute('src')&&a.readyState>=1);",
        "constant tone audio ready",
    )
    src_before = dom.get_node(automation, audio_id)
    src_name = str(src_before["name"])
    src_disk_path = lookup_asset_disk_path(db_path, media_root, src_asset_id)
    src_sha = sha256_hex(src_disk_path)
    jobs_before = len(list_project_tasks(automation, project_id))

    # 2. MediaViewer 单音频双入口：右上圆钮「编辑」下拉（Escape 取消自动还原查看器）+ 舞台右键子菜单
    dom.open_viewer(automation, audio_id)
    dom.click_viewer_edit(automation, "fade-audio", rd=rd)
    dom.wait_selector(automation, "[data-testid=media-viewer]", "viewer closed before audio fade modal", absent=True)
    _wait_audio_fade_modal_ready(automation, "viewer edit audio fade modal")
    assert_layout_clean(automation, "zh 1280x860 audio fade modal")
    rd.press_keycode(KEY_ESC)
    dom.wait_selector(automation, "[data-testid=audio-fade-modal]", "viewer edit fade modal escaped", absent=True)
    dom.wait_selector(automation, "[data-testid=media-viewer-stage]", "viewer restored after audio fade cancel", visible=True)
    assert len(list_project_tasks(automation, project_id)) == jobs_before

    stage_rect = dom.rect_of(automation, "[data-testid=media-viewer-stage]")
    dom.context_menu(
        automation,
        "[data-testid=media-viewer-stage]",
        client_point=(stage_rect["left"] + stage_rect["width"] * 0.5, stage_rect["top"] + stage_rect["height"] * 0.45),
    )
    dom.open_viewer_stage_edit_submenu(automation, rd=rd)
    dom.wait_selector(automation, "[data-testid=viewer-stage-fade-audio]", "viewer stage audio fade item", visible=True)
    rd.click_selector(automation, "[data-testid=viewer-stage-fade-audio]")
    dom.wait_selector(automation, "[data-testid=media-viewer]", "viewer closed from stage menu", absent=True)
    _wait_audio_fade_modal_ready(automation, "viewer stage audio fade modal")

    # 3. 应用 2s/2s 预设、核验起播与中段试听增益变化
    rd.click_selector(automation, "[data-testid=audio-fade-in-preset-2000]")
    rd.click_selector(automation, "[data-testid=audio-fade-out-preset-2000]")
    wait_for(
        automation,
        "const svg=document.querySelector('[data-testid=audio-fade-envelope]');"
        "return document.querySelector('[data-testid=audio-fade-in-input]').value==='2'"
        "&&document.querySelector('[data-testid=audio-fade-out-input]').value==='2'"
        "&&svg&&svg.querySelectorAll('polygon').length===2&&svg.querySelectorAll('line').length===2"
        "&&!document.querySelector('[data-testid=audio-fade-confirm]').disabled;",
        "2s fade-in and 2s fade-out presets applied with envelope overlay",
    )
    ctx.capture_scene(automation, "video-editing-07-audio-fade-modal.png")
    _verify_live_fade_gain_ramp(automation, rd)

    # 4. 提交 WAV 淡入淡出，校验右置 224x64 节点、引用连线、源节点不变、3 段磁盘 RMS 与完成任务聚焦
    before_map = canvas_entries_by_id(automation, project_id)
    tasks_before = len(list_cloud_tasks(automation, project_id))
    rd.click_selector(automation, "[data-testid=audio-fade-confirm]")
    dom.wait_selector(automation, "[data-testid=audio-fade-modal]", "audio fade modal closed on submit", absent=True)
    dom.wait_selector(automation, "[data-testid=canvas-notice]", "audio fade queued notice shown", visible=True)

    wav_job = wait_until(
        lambda: next(
            (
                j
                for j in list_project_tasks(automation, project_id)
                if j.get("operation") == "audio_fade"
                and j.get("source_node_id") == audio_id
                and j.get("status") == "succeeded"
            ),
            None,
        ),
        "WAV audio fade job succeeded",
        timeout=30.0,
        interval=0.1,
    )
    out_id = str(wav_job["output_node_id"])
    wait_for(
        automation,
        f"return Boolean(document.querySelector('[data-id=\"{out_id}\"]'))"
        f"&&Boolean(document.querySelector('.react-flow__edge[data-id=\"{audio_id}->{out_id}\"]'));",
        "faded WAV audio node and reference edge rendered",
    )
    after_map = canvas_entries_by_id(automation, project_id)
    assert len(after_map) == len(before_map) + 1
    out_entry = after_map[out_id]
    src_entry = after_map[audio_id]
    assert out_entry["node"]["name"] == f"{src_name} · 淡入淡出", out_entry["node"]["name"]
    assert out_entry["node"]["type"] == "audio" and out_entry["node"]["type_locked"] is True
    assert out_entry["node"]["media"]["has_derivation"] is True and out_entry["node"]["media"]["has_metadata"] is False
    _assert_audio_node_default_size(automation, out_id, out_entry)
    assert out_entry["x"] >= src_entry["x"] + src_entry["width"] - 0.5
    assert_no_overlap_with(out_entry, list(after_map.values()), "faded WAV node overlap")

    src_after = dom.get_node(automation, audio_id)
    for key in ("current_asset_id", "selected_version_id", "version_count", "node_references"):
        assert src_after[key] == src_before[key], (key, src_before[key], src_after[key])
    assert sha256_hex(src_disk_path) == src_sha
    assert len(list_cloud_tasks(automation, project_id)) == tasks_before

    wav_info = _verify_audio_fade_derivation_db(
        db_path,
        media_root,
        out_id,
        expected_source_asset_id=src_asset_id,
        expected_fade_in_ms=2000,
        expected_fade_out_ms=2000,
        expected_format="wav",
        expected_mime="audio/wav",
    )
    _assert_disk_fade_rms(src_disk_path, wav_info["disk_path"])

    open_task_list(automation, rd)
    wav_job_id = str(wav_job["id"])
    dom.wait_selector(automation, f'[data-testid="task-item-{wav_job_id}"]', "completed audio fade card", visible=True)
    assert dom.text_of(automation, f'[data-testid="task-item-{wav_job_id}"] [data-testid="task-item-operation"]') == "音频淡入淡出"
    rd.click_selector(automation, f'[data-testid="task-item-{wav_job_id}"] [data-testid="task-item-main"]')
    dom.wait_selector(automation, "[data-testid=task-list-popover]", "task list closed after focusing faded audio", absent=True)
    wait_for(
        automation,
        f"const sel=[...document.querySelectorAll('.react-flow__node.selected')].map(n=>n.dataset.id);"
        f"return sel.length===1&&sel[0]==={json.dumps(out_id)};",
        "clicking completed audio fade job focused new node",
    )
    return out_id
