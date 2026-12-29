"""音频淡入淡出与本地 FFmpeg 后台转码队列 E2E 闭环（由 video_editing 套件调用）"""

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

from e2e import dom
from e2e.harness import (
    NULL_SINK_NAME,
    Automation,
    SuiteContext,
    stop_process,
    wait_for,
    wait_until,
    with_pdeathsig,
)
from e2e.i18n_checks import assert_layout_clean, assert_no_cjk
from e2e.media_fixtures import sha256_hex, write_wav
from e2e.remote_desktop import KEY_ESC, KEY_LEFT, KEY_RIGHT, KEY_Z, RemoteDesktopSession
from e2e.media_editor_helpers import (
    RUNNING_PROGRESS_EN_RE,
    RUNNING_PROGRESS_ZH_RE,
    assert_no_overlap_with,
    assert_task_list_popover_layout,
    blobs_count,
    canvas_entries_by_id,
    close_task_list,
    decode_audio_to_pcm,
    ensure_focus,
    list_cloud_tasks,
    list_project_tasks,
    lookup_asset_disk_path,
    lookup_node_asset_disk_info,
    open_task_list,
    rects_overlap,
    wait_local_job,
)

FADE_ARCHIVE_RE = re.compile(
    r"-fade-in\d{2}m\d{2}s\d{3}ms-out\d{2}m\d{2}s\d{3}ms\.(wav|mp3|flac|ogg)$"
)


def _make_transcode_stress_ogg(path: Path, *, duration_s: int = 360) -> bytes:
    """合成粉红噪声单声道 48kHz OGG Vorbis：低质量快速生成，audio_fade 按 q5 重编码耗时数秒便于观测进度与取消"""
    ffmpeg = shutil.which("ffmpeg")
    if not ffmpeg:
        raise RuntimeError("video_editing E2E requires ffmpeg")
    path.parent.mkdir(parents=True, exist_ok=True)
    cmd = [
        ffmpeg, "-y", "-nostdin", "-v", "error",
        "-f", "lavfi", "-i",
        f"anoisesrc=color=pink:amplitude=0.4:sample_rate=48000:duration={duration_s}",
        "-ac", "1", "-c:a", "libvorbis", "-q:a", "1",
        str(path),
    ]
    subprocess.run(cmd, check=True, stdin=subprocess.DEVNULL, capture_output=True, timeout=60)
    return path.read_bytes()


def _pcm_rms(
    raw_s16le: bytes,
    *,
    start_s: float = 0.0,
    end_s: float | None = None,
    sample_rate: int = 48000,
    channels: int = 2,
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


def _wait_audio_fade_modal_ready(automation: Automation, label: str, *, require_waveform: bool = True) -> None:
    dom.wait_selector(automation, "[data-testid=audio-fade-modal]", f"{label} modal open", visible=True)
    wait_for(
        automation,
        "const a=document.querySelector('[data-testid=audio-fade-audio]');"
        "return Boolean(a&&a.readyState>=1&&Number.isFinite(a.duration)&&a.duration>0);",
        f"{label} audio metadata ready",
        timeout=15.0,
    )
    if require_waveform:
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


def _assert_audio_fade_modal_layout(
    automation: Automation, label: str, *, check_no_cjk: bool = False
) -> None:
    dom.wait_selector(automation, "[data-testid=audio-fade-modal]", f"{label} modal", visible=True)
    if check_no_cjk:
        assert_no_cjk(automation, label)
    assert_layout_clean(automation, label)
    snap = automation.eval(
        """
        const modal = document.querySelector('[data-testid=audio-fade-modal]');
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
          '.media-editor-header',
          '[data-testid=audio-fade-total-duration]',
          '[data-testid=audio-fade-playhead-clock]',
          '[data-testid=audio-fade-stage]',
          '[data-testid=audio-fade-waveform-track]',
          '[data-testid=audio-fade-handle-in]',
          '[data-testid=audio-fade-handle-out]',
          '[data-testid=audio-fade-home]',
          '[data-testid=audio-fade-play-toggle]',
          '[data-testid=audio-fade-loop-toggle]',
          '.media-editor-inspector',
          '[data-testid=audio-fade-reset-in]',
          '[data-testid=audio-fade-reset-out]',
          '[data-testid=audio-fade-reset]',
          '[data-testid=audio-fade-in-input]',
          '[data-testid=audio-fade-out-input]',
          '[data-testid=audio-fade-in-preset-0]',
          '[data-testid=audio-fade-in-preset-3000]',
          '[data-testid=audio-fade-out-preset-0]',
          '[data-testid=audio-fade-out-preset-3000]',
          '[data-testid=audio-fade-cancel]',
          '[data-testid=audio-fade-confirm]',
        ].map(rectOf);
        const resetBtn = rectOf('[data-testid=audio-fade-reset]');
        const actions = rectOf('.media-editor-insp-foot-r');
        const waveWell = rectOf('.media-editor-wave-well');
        const waveTrack = rectOf('[data-testid=audio-fade-waveform-track]');
        const handleIn = rectOf('[data-testid=audio-fade-handle-in]');
        const handleOut = rectOf('[data-testid=audio-fade-handle-out]');
        const inspector = rectOf('.media-editor-inspector');
        const groups = [...modal.querySelectorAll('.media-editor-insp-section')].map((el) => {
          const r = el.getBoundingClientRect();
          const chips = [...el.querySelectorAll('.media-editor-fade-presets button')].map((chip) => {
            const cr = chip.getBoundingClientRect();
            return { left: cr.left, right: cr.right, top: cr.top, bottom: cr.bottom, text: chip.textContent?.trim() || '' };
          });
          return { left: r.left, right: r.right, top: r.top, bottom: r.bottom, chips };
        });
        const inputs = [...modal.querySelectorAll('[data-testid=audio-fade-in-input],[data-testid=audio-fade-out-input]')].map((el) => {
          const r = el.getBoundingClientRect();
          return { left: r.left, right: r.right, top: r.top, bottom: r.bottom };
        });
        return {
          vw: innerWidth, vh: innerHeight,
          docOverflow: document.documentElement.scrollWidth > innerWidth + 1,
          modal: { left: mr.left, right: mr.right, top: mr.top, bottom: mr.bottom, sw: modal.scrollWidth, cw: modal.clientWidth },
          items, resetBtn, actions, waveWell, waveTrack, handleIn, handleOut, inspector, groups, inputs,
        };
        """
    )
    assert not snap["docOverflow"], (label, snap)
    mr = snap["modal"]
    assert mr["left"] >= -0.5 and mr["right"] <= snap["vw"] + 0.5, (label, snap)
    assert mr["top"] >= -0.5 and mr["bottom"] <= snap["vh"] + 0.5, (label, snap)
    assert mr["sw"] <= mr["cw"] + 1, (label, snap)
    assert snap["waveWell"] is not None and snap["waveWell"]["height"] >= 195, (label, snap["waveWell"])
    assert snap["inspector"] is not None and snap["inspector"]["width"] >= 240, (label, snap["inspector"])
    assert snap["waveTrack"] is not None and snap["handleIn"] is not None and snap["handleOut"] is not None, (label, snap)
    for handle in (snap["handleIn"], snap["handleOut"]):
        assert abs(handle["top"] - snap["waveTrack"]["top"]) <= 2.0, (label, "fade handle must anchor at top edge", handle, snap["waveTrack"])
        assert handle["height"] <= 24.0, (label, "fade handle must be compact top-corner tab", handle)
    for item in snap["items"]:
        assert item is not None, (label, snap)
        assert item["width"] > 0 and item["height"] > 0, (label, item)
        assert item["left"] >= mr["left"] - 1.0 and item["right"] <= mr["right"] + 1.0, (label, item, mr)
        assert item["top"] >= mr["top"] - 1.0 and item["bottom"] <= mr["bottom"] + 1.0, (label, item, mr)
        assert item["left"] >= -0.5 and item["right"] <= snap["vw"] + 0.5, (label, item, snap["vw"])
        assert item["top"] >= -0.5 and item["bottom"] <= snap["vh"] + 0.5, (label, item, snap["vh"])
    if snap["resetBtn"] and snap["actions"]:
        assert not rects_overlap(snap["resetBtn"], snap["actions"]), (label, snap["resetBtn"], snap["actions"])
    for idx, group in enumerate(snap["groups"]):
        for other in snap["groups"][idx + 1 :]:
            assert not rects_overlap(group, other), (label, snap["groups"])
        chips = group["chips"]
        for cidx, chip in enumerate(chips):
            for other_chip in chips[cidx + 1 :]:
                assert not rects_overlap(chip, other_chip), (label, chips)
    for idx, inp in enumerate(snap["inputs"]):
        for other in snap["inputs"][idx + 1 :]:
            assert not rects_overlap(inp, other), (label, snap["inputs"])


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


def _verify_audio_fade_source_info_drawer(
    automation: Automation,
    ctx: SuiteContext,
    out_node_id: str,
    *,
    locale_zh: bool,
    expected_fade_in_text: str,
    expected_fade_out_text: str,
    expected_format_text: str,
    screenshot_name: str | None = None,
) -> None:
    dom.context_menu(automation, f'[data-id="{out_node_id}"] .node-main-card')
    dom.wait_selector(automation, "[data-testid=node-context-menu]", "faded audio context menu", visible=True)
    assert not dom.exists(automation, "[data-testid=node-context-save-prompt]")
    assert dom.text_of(automation, "[data-testid=node-context-metadata]") == (
        "来源信息" if locale_zh else "Source Info"
    )
    dom.click(automation, "[data-testid=node-context-metadata]")
    dom.wait_selector(automation, "[data-testid=viewer-metadata-panel]", "fade source info drawer", visible=True)
    dom.wait_selector(automation, "[data-testid=viewer-derivation-operation]", "fade derivation op", visible=True)
    time.sleep(0.25)

    drawer = automation.eval(
        "const panel=document.querySelector('[data-testid=viewer-metadata-panel]');"
        "const title=panel.querySelector('header span');"
        "const tr=title.getBoundingClientRect();"
        "const table=panel.querySelector('table');"
        "const tools=document.querySelector('[data-testid=viewer-stage-tools]').getBoundingClientRect();"
        "const chrome=document.querySelector('.viewer-stage-chrome').getBoundingClientRect();"
        "const paramRows=[...panel.querySelectorAll('table tbody tr')].map(r=>({testid:r.dataset.testid,text:r.textContent.trim()}));"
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
        "chromeRect:{left:chrome.left,right:chrome.right,top:chrome.top,bottom:chrome.bottom}};"
    )
    if locale_zh:
        assert drawer["aria"] == "来源信息", drawer
        assert drawer["op"] == "音频淡入淡出", drawer
        assert drawer["caption"] == "淡入淡出参数", drawer
        assert "原音频" in drawer["srcText"] and "原图" not in drawer["srcText"], drawer
    else:
        assert drawer["aria"] == "Source Info", drawer
        assert drawer["op"] == "Audio Fade", drawer
        assert drawer["caption"] == "Fade Parameters", drawer
        assert "Source audio" in drawer["srcText"], drawer
        assert_no_cjk(automation, "en audio fade source info drawer")
    assert "tabular-nums" in drawer["tableClass"], drawer["tableClass"]
    by_id = {row["testid"]: row["text"] for row in drawer["paramRows"]}
    assert list(by_id.keys()) == [
        "viewer-parameter-fade_in",
        "viewer-parameter-fade_out",
        "viewer-parameter-audio_duration",
        "viewer-parameter-output_format",
    ], drawer
    assert expected_fade_in_text in by_id["viewer-parameter-fade_in"], by_id
    assert expected_fade_out_text in by_id["viewer-parameter-fade_out"], by_id
    assert expected_format_text in by_id["viewer-parameter-output_format"], by_id
    assert not drawer["hasApply"] and not drawer["hasModel"] and not drawer["hasCopyPrompt"], drawer
    assert drawer["titleScrollWidth"] <= drawer["titleClientWidth"] + 1, drawer
    assert not rects_overlap(drawer["toolsRect"], drawer["titleRect"]), drawer
    assert not rects_overlap(drawer["chromeRect"], drawer["titleRect"]), drawer
    assert not rects_overlap(drawer["toolsRect"], drawer["chromeRect"]), drawer
    assert_layout_clean(automation, f"{'zh' if locale_zh else 'en'} audio fade source info drawer")
    if screenshot_name:
        ctx.capture_scene(automation, screenshot_name)
    close_sel = "[data-testid=media-viewer] [aria-label=关闭]" if locale_zh else "[data-testid=media-viewer] [aria-label=Close]"
    dom.click(automation, close_sel)
    dom.wait_selector(automation, "[data-testid=media-viewer]", "fade source info viewer close", absent=True)


def _verify_live_pipewire_fade_audition(
    automation: Automation,
    rd: RemoteDesktopSession,
    env: dict[str, str],
    temp_path: Path,
) -> dict[str, float]:
    """真实试听期间经 pw-record 采集 kurobako-e2e-null 监听流，实测 WebKitGTK 播放信号按线性淡入淡出包络衰减"""
    pw_record = shutil.which("pw-record")
    if not pw_record:
        raise RuntimeError("audio_fade E2E requires pw-record")

    # 确认播放前处于起点时已应用零增益（避免起播突发爆音）
    pre_vol = float(automation.eval("return document.querySelector('[data-testid=audio-fade-audio]').volume;"))
    assert pre_vol < 0.01, f"expected near-zero gain at t=0 with fade-in enabled, got {pre_vol}"

    capture_path = temp_path / "audio-fade-live-capture.pcm"
    log_path = temp_path / "pw-record-fade.log"
    with capture_path.open("wb") as out, log_path.open("w") as err_log:
        rec = subprocess.Popen(
            with_pdeathsig([
                pw_record,
                "--target", NULL_SINK_NAME,
                "-P", "stream.capture.sink=true",
                "--raw", "--rate", "48000", "--channels", "2", "--format", "s16",
                "-",
            ]),
            env=env,
            stdin=subprocess.DEVNULL,
            stdout=out,
            stderr=err_log,
            start_new_session=True,
        )
        try:
            time.sleep(0.35)
            if rec.poll() is not None:
                raise RuntimeError(f"pw-record exited early ({rec.returncode}): {log_path.read_text(errors='replace')}")
            rd.click_selector(automation, "[data-testid=audio-fade-play-toggle]")
            start_info = wait_until(
                lambda: automation.eval(
                    "const a=document.querySelector('[data-testid=audio-fade-audio]');"
                    "return (a&&!a.paused&&a.currentTime>0)?{t:a.currentTime,vol:a.volume}:null;"
                ),
                "audio fade audition started playing",
                timeout=8.0,
                interval=0.02,
            )
            start_bytes = capture_path.stat().st_size if capture_path.exists() else 0
            start_media_t = float(start_info["t"])

            wait_for(
                automation,
                "const a=document.querySelector('[data-testid=audio-fade-audio]');"
                "return Boolean(a&&a.ended&&a.paused);",
                "audio fade audition played to completion",
                timeout=15.0,
                interval=0.05,
            )
            time.sleep(0.35)
        finally:
            stop_process(rec)

    raw_pcm = capture_path.read_bytes()
    assert len(raw_pcm) > 48000 * 4 * 4, f"captured PCM too short: {len(raw_pcm)} bytes"
    # 采样索引相对音频真实起播时刻 0.0s 对齐（立体声 s16le 为 4 字节/帧）
    origin_s = max(0.0, (start_bytes // 4) / 48000.0 - start_media_t)
    in_early = _pcm_rms(raw_pcm, start_s=origin_s + 0.15, end_s=origin_s + 0.70, sample_rate=48000, channels=2)
    in_late = _pcm_rms(raw_pcm, start_s=origin_s + 1.15, end_s=origin_s + 1.70, sample_rate=48000, channels=2)
    mid = _pcm_rms(raw_pcm, start_s=origin_s + 2.40, end_s=origin_s + 3.60, sample_rate=48000, channels=2)
    out_early = _pcm_rms(raw_pcm, start_s=origin_s + 4.30, end_s=origin_s + 4.85, sample_rate=48000, channels=2)
    out_late = _pcm_rms(raw_pcm, start_s=origin_s + 5.30, end_s=origin_s + 5.85, sample_rate=48000, channels=2)
    metrics = {
        "origin_s": round(origin_s, 3),
        "in_early": round(in_early, 5),
        "in_late": round(in_late, 5),
        "mid": round(mid, 5),
        "out_early": round(out_early, 5),
        "out_late": round(out_late, 5),
    }
    print(f"audio_fade live PipeWire RMS: {metrics}")
    assert mid > 0.01, f"expected audible WebKitGTK playback on {NULL_SINK_NAME}, got {metrics}"
    assert in_early < mid * 0.45, f"expected attenuated fade-in start, got {metrics}"
    assert in_late > in_early * 1.5, f"expected rising fade-in ramp, got {metrics}"
    assert out_late < mid * 0.45, f"expected attenuated fade-out tail, got {metrics}"
    assert out_early > out_late * 1.5, f"expected falling fade-out ramp, got {metrics}"
    return metrics


def _assert_disk_fade_rms(src_path: Path, out_path: Path) -> dict[str, float]:
    src_pcm = decode_audio_to_pcm(src_path, sample_rate=16000)
    out_pcm = decode_audio_to_pcm(out_path, sample_rate=16000)
    src_mid = _pcm_rms(src_pcm, start_s=2.5, end_s=3.5, sample_rate=16000, channels=1)
    in_early = _pcm_rms(out_pcm, start_s=0.0, end_s=0.5, sample_rate=16000, channels=1)
    in_late = _pcm_rms(out_pcm, start_s=1.3, end_s=1.8, sample_rate=16000, channels=1)
    mid = _pcm_rms(out_pcm, start_s=2.5, end_s=3.5, sample_rate=16000, channels=1)
    out_early = _pcm_rms(out_pcm, start_s=4.2, end_s=4.7, sample_rate=16000, channels=1)
    out_late = _pcm_rms(out_pcm, start_s=5.5, end_s=6.0, sample_rate=16000, channels=1)
    metrics = {
        "src_mid": round(src_mid, 5),
        "in_early": round(in_early, 5),
        "in_late": round(in_late, 5),
        "mid": round(mid, 5),
        "out_early": round(out_early, 5),
        "out_late": round(out_late, 5),
    }
    print(f"audio_fade disk decoded RMS: {metrics}")
    assert abs(mid - src_mid) / max(src_mid, 1e-6) < 0.05, metrics
    assert in_early < mid * 0.25 and in_early < in_late < mid, metrics
    assert out_late < mid * 0.25 and out_late < out_early < mid, metrics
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
    env: dict[str, str],
    move_target_id: str,
) -> str:
    """验收音频淡入淡出双入口、实时 PipeWire 试听 RMS、完成落盘、来源信息、长音频取消零残留及重做栈保护"""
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

    # 2. 画布 Node Action Bar「编辑 -> 音频淡入淡出」入口打开并验证默认 0/0 禁用状态与波形渲染，Escape 取消零入队
    dom.open_node_action_edit_menu(automation, audio_id, rd=rd)
    dom.wait_selector(automation, "[data-testid=node-action-bar-fade-audio]", "canvas audio fade item", visible=True)
    assert dom.text_of(automation, "[data-testid=node-action-bar-fade-audio]") == "音频淡入淡出"
    rd.click_selector(automation, "[data-testid=node-action-bar-fade-audio]")
    _wait_audio_fade_modal_ready(automation, "canvas audio fade modal")
    assert automation.eval("return document.querySelector('[data-testid=audio-fade-in-input]').value;") == "0"
    assert automation.eval("return document.querySelector('[data-testid=audio-fade-out-input]').value;") == "0"
    _assert_audio_fade_modal_layout(automation, "zh 1280x860 audio fade modal (canvas)")
    rd.press_keycode(KEY_ESC)
    dom.wait_selector(automation, "[data-testid=audio-fade-modal]", "audio fade modal escaped", absent=True)
    assert len(list_project_tasks(automation, project_id)) == jobs_before

    # 3. MediaViewer 单音频「编辑」下拉入口（先关查看器再开模态，Escape 取消自动还原查看器）
    dom.open_viewer(automation, audio_id)
    dom.click_viewer_edit(automation, "fade-audio", rd=rd)
    dom.wait_selector(automation, "[data-testid=media-viewer]", "viewer closed before audio fade modal", absent=True)
    _wait_audio_fade_modal_ready(automation, "viewer edit audio fade modal")
    rd.press_keycode(KEY_ESC)
    dom.wait_selector(automation, "[data-testid=audio-fade-modal]", "viewer edit fade modal escaped", absent=True)
    dom.wait_selector(automation, "[data-testid=media-viewer-stage]", "viewer restored after audio fade cancel", visible=True)

    # 4. MediaViewer 舞台右键菜单「编辑」子菜单入口（先关查看器再开模态）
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

    # 5. 指针拖拽手柄、键盘 Shift+方向键 1s 微调、超限预设禁用与重置交互
    in_handle = dom.rect_of(automation, "[data-testid=audio-fade-handle-in]")
    track_rect = dom.rect_of(automation, "[data-testid=audio-fade-waveform-track]")
    rd.drag_pointer(
        automation,
        (in_handle["left"] + in_handle["width"] * 0.5, in_handle["top"] + in_handle["height"] * 0.5),
        (track_rect["left"] + track_rect["width"] * 0.25, in_handle["top"] + in_handle["height"] * 0.5),
        steps=6,
    )
    wait_for(
        automation,
        "const h=document.querySelector('[data-testid=audio-fade-handle-in]');"
        "const btn=document.querySelector('[data-testid=audio-fade-confirm]');"
        "return Boolean(h&&Number(h.getAttribute('aria-valuenow'))>800&&btn&&!btn.disabled);",
        "dragged fade-in handle updated value and enabled submit",
    )
    before_in_ms = int(
        automation.eval("return Number(document.querySelector('[data-testid=audio-fade-handle-in]').getAttribute('aria-valuenow'));")
    )
    rd.press_keycode(KEY_RIGHT, shift=True)
    wait_for(
        automation,
        "const cur=Number(document.querySelector('[data-testid=audio-fade-handle-in]').getAttribute('aria-valuenow'));"
        f"return cur>={before_in_ms + 900};",
        "Shift+ArrowRight nudges fade-in handle by 1s",
    )

    out_handle = dom.rect_of(automation, "[data-testid=audio-fade-handle-out]")
    rd.drag_pointer(
        automation,
        (out_handle["left"] + out_handle["width"] * 0.5, out_handle["top"] + out_handle["height"] * 0.5),
        (track_rect["left"] + track_rect["width"] * 0.80, out_handle["top"] + out_handle["height"] * 0.5),
        steps=6,
    )
    wait_for(
        automation,
        "return Number(document.querySelector('[data-testid=audio-fade-handle-out]').getAttribute('aria-valuenow'))>500;",
        "dragged fade-out handle updated value",
    )
    before_out_ms = int(
        automation.eval("return Number(document.querySelector('[data-testid=audio-fade-handle-out]').getAttribute('aria-valuenow'));")
    )
    rd.press_keycode(KEY_LEFT, shift=True)
    wait_for(
        automation,
        "const cur=Number(document.querySelector('[data-testid=audio-fade-handle-out]').getAttribute('aria-valuenow'));"
        f"return cur>={before_out_ms + 900};",
        "Shift+ArrowLeft increases fade-out handle by 1s",
    )

    # 验证超出剩余可用时长的预设芯片自动禁用，重置归零后禁用提交
    dom.set_input(automation, "audio-fade-in-input", "4")
    dom.set_input(automation, "audio-fade-out-input", "0")
    wait_for(
        automation,
        "return Boolean(document.querySelector('[data-testid=audio-fade-out-preset-3000]')?.disabled);",
        "out-of-range fade-out preset disabled when fade-in is 4s",
    )
    rd.click_selector(automation, "[data-testid=audio-fade-reset]")
    wait_for(
        automation,
        "return document.querySelector('[data-testid=audio-fade-in-input]').value==='0'"
        "&&document.querySelector('[data-testid=audio-fade-out-input]').value==='0'"
        "&&document.querySelector('[data-testid=audio-fade-confirm]').disabled;",
        "reset clears fade values and disables confirm",
    )

    # 快捷预设设置 2s 淡入 / 2s 淡出并核验包络遮罩渲染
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
    _assert_audio_fade_modal_layout(automation, "zh 1280x860 audio fade modal (2s/2s)")
    # 验证有未保存修改时按 Escape 弹出 3 键确认框，点继续编辑保留当前淡入淡出值
    rd.press_keycode(KEY_ESC)
    dom.wait_selector(automation, "[data-testid=audio-fade-unsaved-dialog]", "audio fade unsaved dialog", visible=True)
    for btn in ("discard", "keep", "commit"):
        dom.wait_selector(automation, f"[data-testid=audio-fade-unsaved-{btn}]", f"audio fade unsaved button {btn}", visible=True)
    rd.click_selector(automation, "[data-testid=audio-fade-unsaved-keep]")
    dom.wait_selector(automation, "[data-testid=audio-fade-unsaved-dialog]", "audio fade unsaved dialog closed (keep)", absent=True)
    assert automation.eval("return document.querySelector('[data-testid=audio-fade-in-input]')?.value;") == "2"
    assert automation.eval("return document.querySelector('[data-testid=audio-fade-out-input]')?.value;") == "2"
    ctx.capture_scene(automation, "video-editing-07-audio-fade-modal.png")

    # 6. 真实试听播放期间采集 PipeWire 虚拟监听流 RMS
    _verify_live_pipewire_fade_audition(automation, rd, env, temp_path)

    # 7. 提交真实 WAV 淡入淡出并核验右置 224x64 新节点、普通引用连线、源节点不变、磁盘 RMS 与来源信息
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
    _verify_audio_fade_source_info_drawer(
        automation,
        ctx,
        out_id,
        locale_zh=True,
        expected_fade_in_text="00:02.0",
        expected_fade_out_text="00:02.0",
        expected_format_text="WAV",
        screenshot_name="video-editing-08-audio-fade-source-info.png",
    )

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

    # 8. 足够长的真实 OGG Vorbis 压力夹具：观测活跃计数与中间进度 -> 取消 -> 零节点/Blob/临时目录残留
    stress_path = temp_path / "audio-fade-stress-vorbis.ogg"
    _make_transcode_stress_ogg(stress_path, duration_s=360)
    stress_id = dom.add_node_at(automation, "audio", 200, 560)
    stress_asset_id = dom.import_node_media(automation, stress_id, stress_path)
    wait_for(
        automation,
        f"const a=document.querySelector('[data-id=\"{stress_id}\"] audio');"
        "return Boolean(a&&a.getAttribute('src')&&a.readyState>=1);",
        "stress OGG audio ready",
    )
    dom.click(automation, "[data-testid=zoom-fit]")
    dom.wait_viewport_stable(automation, "fit before stress audio fade")
    local_tasks_tmp = db_path.parent / "tmp" / "local-tasks"
    blobs_before = blobs_count(db_path)
    nodes_before = len(canvas_entries_by_id(automation, project_id))

    dom.click_node_action_edit(automation, stress_id, "fade-audio", rd=rd)
    _wait_audio_fade_modal_ready(automation, "stress OGG audio fade modal", require_waveform=False)
    rd.click_selector(automation, "[data-testid=audio-fade-in-preset-2000]")
    rd.click_selector(automation, "[data-testid=audio-fade-out-preset-2000]")
    wait_for(
        automation,
        "return !document.querySelector('[data-testid=audio-fade-confirm]')?.disabled;",
        "stress audio fade submit enabled",
    )
    rd.click_selector(automation, "[data-testid=audio-fade-confirm]")
    dom.wait_selector(automation, "[data-testid=audio-fade-modal]", "stress audio fade modal closed", absent=True)

    assert automation.eval(
        f"return document.querySelector('[data-id=\"{stress_id}\"] .canvas-node')?.dataset.taskLocked!=='true';"
    ), "audio_fade job must not lock source audio node"

    open_task_list(automation, rd)
    dom.wait_selector(automation, "[data-testid=task-summary-active]", "audio fade active summary badge", visible=True)
    cancel_job = wait_until(
        lambda: next(
            (
                j
                for j in list_project_tasks(automation, project_id)
                if j.get("operation") == "audio_fade"
                and j.get("source_node_id") == stress_id
                and j.get("status") == "running"
            ),
            None,
        ),
        "stress audio_fade running",
        timeout=15.0,
        interval=0.05,
    )
    cancel_job_id = str(cancel_job["id"])
    card_sel = f'[data-testid="task-item-{cancel_job_id}"]'
    dom.wait_selector(automation, card_sel, "running audio fade job card", visible=True)
    assert dom.text_of(automation, f"{card_sel} [data-testid=task-item-operation]") == "音频淡入淡出"
    progress_val = wait_until(
        lambda: automation.eval(
            f"const c=document.querySelector({json.dumps(card_sel)});"
            "if(!c||c.dataset.taskStatus!=='running')return null;"
            "const bar=c.querySelector('[role=progressbar]');"
            "const v=Number(bar?.getAttribute('aria-valuenow'));"
            "const chip=c.textContent||'';"
            "return (Number.isFinite(v)&&v>=1&&v<=99&&chip.includes('%'))?{v,chip}:null;"
        ),
        "audio_fade running progress badge and progressbar updating",
        timeout=10.0,
        interval=0.05,
    )
    assert 1 <= progress_val["v"] <= 99, progress_val
    chip_text = automation.eval(
        f"const c=document.querySelector({json.dumps(card_sel)});"
        "const chips=[...c.querySelectorAll('span')].map(s=>s.textContent.trim());"
        "return chips.find(t=>t.startsWith('生成中 ·'))||'';"
    )
    assert RUNNING_PROGRESS_ZH_RE.match(chip_text), (chip_text, progress_val)
    assert_task_list_popover_layout(automation, "zh 1280x860 task list audio fade running")
    ctx.capture_scene(automation, "video-editing-09-audio-fade-task-running.png")

    rd.click_selector(automation, f'[data-testid="task-action-cancel-{cancel_job_id}"]')
    wait_local_job(automation, cancel_job_id, lambda j: j.get("status") == "cancelled", "audio_fade job cancelled")
    dom.wait_selector(automation, "[data-testid=task-summary-active]", "active summary cleared after audio fade cancel", absent=True)
    leftover = list(local_tasks_tmp.iterdir()) if local_tasks_tmp.exists() else []
    assert leftover == [], f"expected zero leftover temp entries after audio_fade cancel, got {leftover}"
    assert len(canvas_entries_by_id(automation, project_id)) == nodes_before
    assert blobs_count(db_path) == blobs_before
    close_task_list(automation, rd)

    # 9. 撤销 move_nodes 后等待后台 OGG audio_fade 落盘，验证重做栈完好保留且重做不损新节点
    before_move = canvas_entries_by_id(automation, project_id)[move_target_id]
    moved_x = before_move["x"] + 90
    moved_y = before_move["y"] + 45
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
        "helper node moved before undo+audio_fade test",
    )

    dom.click_node_action_edit(automation, stress_id, "fade-audio", rd=rd)
    _wait_audio_fade_modal_ready(automation, "undo preservation audio fade modal", require_waveform=False)
    rd.click_selector(automation, "[data-testid=audio-fade-in-preset-2000]")
    rd.click_selector(automation, "[data-testid=audio-fade-out-preset-2000]")
    wait_for(
        automation,
        "return !document.querySelector('[data-testid=audio-fade-confirm]')?.disabled;",
        "undo test audio fade submit enabled",
    )
    rd.click_selector(automation, "[data-testid=audio-fade-confirm]")
    dom.wait_selector(automation, "[data-testid=audio-fade-modal]", "undo test audio fade modal closed", absent=True)

    active_ogg_job = wait_until(
        lambda: next(
            (
                j
                for j in list_project_tasks(automation, project_id)
                if j.get("id") != cancel_job_id
                and j.get("operation") == "audio_fade"
                and j.get("source_node_id") == stress_id
                and j.get("status") in ("queued", "running", "archiving")
            ),
            None,
        ),
        "OGG audio_fade active before undo",
        timeout=10.0,
        interval=0.05,
    )
    ogg_job_id = str(active_ogg_job["id"])

    ensure_focus(automation, rd)
    rd.press_keycode(KEY_Z, ctrl=True)
    wait_for(
        automation,
        f"const s=await window.mygo.call('Undo.State',{json.dumps(project_id)});"
        "return s.can_redo===true&&s.next_redo_kind==='move_nodes';",
        "move_nodes pushed to redo stack while audio_fade active",
    )

    ogg_job = wait_local_job(
        automation, ogg_job_id, lambda j: j.get("status") == "succeeded", "OGG audio_fade succeeded", timeout=45.0,
    )
    ogg_out_id = str(ogg_job["output_node_id"])
    wait_for(
        automation,
        f"return Boolean(document.querySelector('[data-id=\"{ogg_out_id}\"]'))"
        f"&&Boolean(document.querySelector('.react-flow__edge[data-id=\"{stress_id}->{ogg_out_id}\"]'));",
        "faded OGG node and reference edge landed",
    )

    undo_state = dom.mygo_call(automation, "Undo.State", project_id)
    assert undo_state["can_redo"] is True and undo_state["next_redo_kind"] == "move_nodes", undo_state

    ensure_focus(automation, rd)
    rd.press_keycode(KEY_Z, ctrl=True, shift=True)
    wait_for(
        automation,
        f"const m=new DOMMatrixReadOnly(getComputedStyle(document.querySelector('[data-id=\"{move_target_id}\"]')).transform);"
        f"return Math.abs(m.m41-{moved_x})<0.5&&Math.abs(m.m42-{moved_y})<0.5;",
        "redo restored moved helper node after async audio_fade commit",
    )
    assert dom.exists(automation, f'[data-id="{ogg_out_id}"]')
    assert dom.exists(automation, f'.react-flow__edge[data-id="{stress_id}->{ogg_out_id}"]')
    leftover_after = list(local_tasks_tmp.iterdir()) if local_tasks_tmp.exists() else []
    assert leftover_after == [], f"expected zero leftover temp entries after audio_fade completion, got {leftover_after}"

    _verify_audio_fade_derivation_db(
        db_path,
        media_root,
        ogg_out_id,
        expected_source_asset_id=stress_asset_id,
        expected_fade_in_ms=2000,
        expected_fade_out_ms=2000,
        expected_format="ogg",
        expected_mime="audio/ogg",
    )
    return out_id


def run_narrow_locale_audio_fade_flow(
    automation: Automation,
    env: dict[str, str],
    ctx: SuiteContext,
    temp_path: Path,
    db_path: Path,
    *,
    locale_tag: str,
    quit_after: bool = True,
) -> None:
    """在 860×560 窄视口验收 en / zh-Hans 下 AudioFadeModal、TaskListPopover 进度与取消、以及单侧英文 Source Info"""
    is_zh = locale_tag == "zh-Hans"
    menu_file = "文件" if is_zh else "File"
    menu_quit = "退出 Kurobako" if is_zh else "Quit Kurobako"
    project_id = dom.create_project(automation, f"Audio Fade Narrow {locale_tag}")
    dom.wait_selector(automation, "[data-testid=toolbar-add]", "narrow audio fade canvas toolbar ready")

    stress_path = temp_path / f"narrow-fade-stress-{locale_tag}.ogg"
    short_path = temp_path / f"narrow-fade-short-{locale_tag}.wav"
    _make_transcode_stress_ogg(stress_path, duration_s=360)
    write_wav(short_path, frequency=440.0, duration_ms=4000, sample_rate=48000)
    media_root = temp_path / "config" / "Kurobako" / "media"
    local_tasks_tmp = db_path.parent / "tmp" / "local-tasks"

    stress_id = dom.add_node_at(automation, "audio", 180, 180)
    stress_asset_id = dom.import_node_media(automation, stress_id, stress_path)
    wait_for(
        automation,
        f"const a=document.querySelector('[data-id=\"{stress_id}\"] audio');"
        "return Boolean(a&&a.getAttribute('src')&&a.readyState>=1);",
        f"{locale_tag} narrow stress audio ready",
    )

    with RemoteDesktopSession(env) as rd:
        ensure_focus(automation, rd)
        dom.open_node_action_edit_menu(automation, stress_id, rd=rd)
        dom.wait_selector(automation, "[data-testid=node-action-bar-fade-audio]", f"{locale_tag} audio fade menu", visible=True)
        expected_menu_label = "音频淡入淡出" if is_zh else "Audio Fade"
        assert dom.text_of(automation, "[data-testid=node-action-bar-fade-audio]") == expected_menu_label
        rd.click_selector(automation, "[data-testid=node-action-bar-fade-audio]")
        _wait_audio_fade_modal_ready(automation, f"{locale_tag} 860x560 audio fade modal", require_waveform=False)
        _assert_audio_fade_modal_layout(automation, f"{locale_tag} 860x560 audio fade modal", check_no_cjk=not is_zh)

        # 2. 提交长 OGG 任务 -> 核验 860×560 TaskListPopover 实时进度、零裁切 -> 取消
        rd.click_selector(automation, "[data-testid=audio-fade-in-preset-2000]")
        rd.click_selector(automation, "[data-testid=audio-fade-out-preset-2000]")
        wait_for(
            automation,
            "return !document.querySelector('[data-testid=audio-fade-confirm]')?.disabled;",
            f"{locale_tag} narrow audio fade submit enabled",
        )
        rd.click_selector(automation, "[data-testid=audio-fade-confirm]")
        dom.wait_selector(automation, "[data-testid=audio-fade-modal]", f"{locale_tag} narrow audio fade modal closed", absent=True)

        open_task_list(automation, rd)
        running_job = wait_until(
            lambda: next(
                (
                    j
                    for j in list_project_tasks(automation, project_id)
                    if j.get("operation") == "audio_fade"
                    and j.get("source_node_id") == stress_id
                    and j.get("status") == "running"
                ),
                None,
            ),
            f"{locale_tag} narrow audio_fade running",
            timeout=15.0,
            interval=0.05,
        )
        running_id = str(running_job["id"])
        card_sel = f'[data-testid="task-item-{running_id}"]'
        dom.wait_selector(automation, card_sel, f"{locale_tag} narrow audio fade running card", visible=True)
        op_want = "音频淡入淡出" if is_zh else "Audio Fade"
        assert dom.text_of(automation, f"{card_sel} [data-testid=task-item-operation]") == op_want
        chip_pattern = RUNNING_PROGRESS_ZH_RE if is_zh else RUNNING_PROGRESS_EN_RE
        prefix = "生成中 ·" if is_zh else "Generating ·"
        chip_text = wait_until(
            lambda: automation.eval(
                f"const c=document.querySelector({json.dumps(card_sel)});"
                "if(!c)return null;"
                f"const match=[...c.querySelectorAll('span')].map(s=>s.textContent.trim()).find(t=>t.startsWith({json.dumps(prefix)}));"
                "return match||null;"
            ),
            f"{locale_tag} narrow audio fade progress chip",
            timeout=10.0,
            interval=0.05,
        )
        assert chip_pattern.match(chip_text), chip_text
        assert_task_list_popover_layout(automation, f"{locale_tag} 860x560 task list audio fade running", check_no_cjk=not is_zh)

        rd.click_selector(automation, f'[data-testid="task-action-cancel-{running_id}"]')
        wait_local_job(automation, running_id, lambda j: j.get("status") == "cancelled", f"{locale_tag} narrow audio fade cancelled")
        leftover = list(local_tasks_tmp.iterdir()) if local_tasks_tmp.exists() else []
        assert leftover == [], f"expected zero leftover temp entries after narrow cancel, got {leftover}"
        close_task_list(automation, rd)

        # 3. 英文窄视口完成单侧淡入（淡出为 0 -> None），验证冻结英文命名与英文 Source Info
        if not is_zh:
            short_id = dom.add_node_at(automation, "audio", 460, 180)
            short_asset_id = dom.import_node_media(automation, short_id, short_path)
            short_name = str(dom.get_node(automation, short_id)["name"])
            wait_for(
                automation,
                f"const a=document.querySelector('[data-id=\"{short_id}\"] audio');"
                "return Boolean(a&&a.getAttribute('src')&&a.readyState>=1);",
                "en narrow short audio ready",
            )
            dom.click_node_action_edit(automation, short_id, "fade-audio", rd=rd)
            _wait_audio_fade_modal_ready(automation, "en narrow short audio fade modal")
            dom.set_input(automation, "audio-fade-in-input", "1.5")
            wait_for(
                automation,
                "return !document.querySelector('[data-testid=audio-fade-confirm]')?.disabled;",
                "en narrow short audio fade submit enabled",
            )
            _assert_audio_fade_modal_layout(automation, "en 860x560 audio fade modal (waveform ready)", check_no_cjk=True)
            ctx.capture_scene(automation, "video-editing-10-narrow-en-audio-fade-modal.png")
            rd.click_selector(automation, "[data-testid=audio-fade-confirm]")
            dom.wait_selector(automation, "[data-testid=audio-fade-modal]", "en narrow short audio fade modal closed", absent=True)
            short_job = wait_until(
                lambda: next(
                    (
                        j
                        for j in list_project_tasks(automation, project_id)
                        if j.get("operation") == "audio_fade"
                        and j.get("source_node_id") == short_id
                        and j.get("status") == "succeeded"
                    ),
                    None,
                ),
                "en narrow short audio_fade succeeded",
                timeout=30.0,
            )
            out_id = str(short_job["output_node_id"])
            wait_for(
                automation,
                f"return Boolean(document.querySelector('[data-id=\"{out_id}\"]'));",
                "en narrow faded audio node rendered",
            )
            out_entry = canvas_entries_by_id(automation, project_id)[out_id]
            assert out_entry["node"]["name"] == f"{short_name} · Fade", (out_entry["node"]["name"], short_name)
            _assert_audio_node_default_size(automation, out_id, out_entry)
            _verify_audio_fade_derivation_db(
                db_path,
                media_root,
                out_id,
                expected_source_asset_id=short_asset_id,
                expected_fade_in_ms=1500,
                expected_fade_out_ms=0,
                expected_format="wav",
                expected_mime="audio/wav",
            )
            dom.click(automation, "[data-testid=zoom-fit]")
            dom.wait_viewport_stable(automation, "fit before en narrow fade source info")
            _verify_audio_fade_source_info_drawer(
                automation,
                ctx,
                out_id,
                locale_zh=False,
                expected_fade_in_text="00:01.5",
                expected_fade_out_text="None",
                expected_format_text="WAV",
            )

        dom.flush_pending(automation)
        if quit_after:
            automation.menu(menu_file, menu_quit)
