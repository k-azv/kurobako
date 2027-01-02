"""给视频合入新音轨与双输入衍生来源 E2E 闭环（由 video_editing 套件调用）"""

from __future__ import annotations

import json
from pathlib import Path
import re
from typing import Any

from e2e import db, dom
from e2e.harness import Automation, SuiteContext, wait_for, wait_until
from e2e.i18n_checks import assert_layout_clean
from e2e.media_editor_helpers import (
    assert_no_overlap_with,
    canvas_entries_by_id,
    list_project_tasks,
    lookup_asset_disk_path,
    make_segmented_mp4,
    open_task_list,
    rects_overlap,
)
from e2e.media_fixtures import sha256_hex, write_wav
from e2e.remote_desktop import KEY_LEFT, RemoteDesktopSession

MUX_ARCHIVE_RE = re.compile(r"-mux\.mp4$")
MUX_DURATION_RE = re.compile(r"^\d{2}:\d{2}\.\d(?:\d{2})?$")


def _wait_mux_modal_ready(automation: Automation, label: str) -> None:
    dom.wait_selector(automation, "[data-testid=video-editor-modal]", f"{label} modal open", visible=True)
    dom.wait_selector(automation, "[data-testid=video-mux-stage]", f"{label} mux tool active", visible=True)
    wait_for(
        automation,
        "const v=document.querySelector('[data-testid=video-mux-video]');"
        "return Boolean(v&&v.readyState>=1&&Number.isFinite(v.duration)&&v.duration>0);",
        f"{label} video metadata ready",
        timeout=15.0,
    )


def _pick_canvas_audio_in_mux_modal(
    automation: Automation,
    rd: RemoteDesktopSession,
    audio_node_id: str,
    label: str,
) -> None:
    rd.click_selector(automation, "[data-testid=video-mux-choose-audio]")
    dom.wait_selector(automation, "[data-testid=video-mux-picker]", f"{label} picker open", visible=True)
    item_sel = f'[data-testid="video-mux-picker-item-canvas-{audio_node_id}"]'
    dom.wait_selector(automation, item_sel, f"{label} canvas audio row", visible=True)
    rd.click_selector(automation, item_sel)
    wait_for(
        automation,
        "const p=document.querySelector('[data-testid=video-mux-picker]');"
        "return Boolean(!p||p.hasAttribute('hidden'));",
        f"{label} returned to main view",
    )


def _verify_mux_derivation_db(
    db_path: Path,
    media_root: Path,
    output_node_id: str,
    *,
    expected_source_node_id: str,
    expected_source_asset_id: str,
    expected_audio_asset_id: str,
    expected_mode: str,
    expected_original_volume_pct: int,
    expected_audio_volume_pct: int,
    expected_offset_ms: int,
    expected_duration_policy: str,
) -> dict[str, Any]:
    rows = db.query_readonly(
        db_path,
        """
        SELECT n.id AS node_id, n.name AS node_name, n.current_asset_id,
               pa.name AS asset_name, pa.kind AS asset_kind,
               b.relative_path, b.mime_type, b.width, b.height,
               ad.operation, ad.params_json
        FROM nodes n
        JOIN project_assets pa ON pa.id = n.current_asset_id
        JOIN blobs b ON b.id = pa.blob_id
        LEFT JOIN asset_derivations ad ON ad.asset_id = pa.id
        WHERE n.id = ?
        """,
        (output_node_id,),
    )
    assert len(rows) == 1, (output_node_id, rows)
    info = dict(rows[0])
    assert info["mime_type"] == "video/mp4", info
    assert info["asset_kind"] == "video", info
    assert info["operation"] == "video_mux_audio", info
    assert MUX_ARCHIVE_RE.search(str(info["asset_name"])), info["asset_name"]
    disk_path = media_root / info["relative_path"]
    assert disk_path.is_file() and disk_path.stat().st_size > 0, disk_path

    inputs = db.query_readonly(
        db_path,
        """
        SELECT slot_index, input_asset_id, kind, role
        FROM asset_derivation_inputs
        WHERE output_asset_id = ?
        ORDER BY slot_index ASC
        """,
        (info["current_asset_id"],),
    )
    assert inputs == [
        {
            "slot_index": 0,
            "input_asset_id": expected_source_asset_id,
            "kind": "video",
            "role": "source",
        },
        {
            "slot_index": 1,
            "input_asset_id": expected_audio_asset_id,
            "kind": "audio",
            "role": "audio",
        },
    ], inputs

    refs = db.query_readonly(
        db_path,
        "SELECT source_node_id, target_node_id FROM node_references WHERE target_node_id = ?",
        (output_node_id,),
    )
    assert refs == [
        {"source_node_id": expected_source_node_id, "target_node_id": output_node_id}
    ], refs

    params = json.loads(info["params_json"])
    assert params["mode"] == expected_mode, params
    assert params["original_volume_pct"] == expected_original_volume_pct, params
    assert params["audio_volume_pct"] == expected_audio_volume_pct, params
    assert params["audio_offset_ms"] == expected_offset_ms, params
    assert params["duration_policy"] == expected_duration_policy, params
    assert params["source_video_has_audio"] is True, params
    assert params["output_width"] == 320 and params["output_height"] == 180, params
    info["params"] = params
    info["disk_path"] = disk_path
    return info


def _verify_mux_source_info_drawer(
    automation: Automation,
    ctx: SuiteContext,
    output_node_id: str,
    *,
    expected_original_volume_pct: int,
    expected_audio_volume_pct: int,
    expected_offset_text: str,
    expected_policy_text: str,
) -> None:
    """保留双来源「来源信息」抽屉与 SourcePreviewDialog 真实音视频播放/拖动预览验收"""
    dom.context_menu(automation, f'[data-id="{output_node_id}"] .node-main-card')
    dom.wait_selector(automation, "[data-testid=node-context-menu]", "muxed video context menu", visible=True)
    assert not dom.exists(automation, "[data-testid=node-context-save-prompt]")
    assert dom.text_of(automation, "[data-testid=node-context-metadata]") == "来源信息"
    dom.click(automation, "[data-testid=node-context-metadata]")
    dom.wait_selector(automation, "[data-testid=viewer-metadata-panel]", "mux source info drawer", visible=True)
    dom.wait_selector(automation, "[data-testid=viewer-derivation-operation]", "mux derivation op", visible=True)
    dom.wait_settled(automation, "[data-testid=viewer-metadata-panel]", "mux source info drawer settled", include_ancestors=True)

    drawer = automation.eval(
        "const panel=document.querySelector('[data-testid=viewer-metadata-panel]');"
        "const title=panel.querySelector('header span');"
        "const tr=title.getBoundingClientRect();"
        "const tools=document.querySelector('[data-testid=viewer-stage-tools]').getBoundingClientRect();"
        "const chrome=document.querySelector('.viewer-stage-chrome').getBoundingClientRect();"
        "const paramRows=[...panel.querySelectorAll('table tbody tr')].map(r=>({testid:r.dataset.testid,text:r.textContent.trim()}));"
        "const src0=panel.querySelector('[data-testid=metadata-input-0]')?.textContent?.trim()??'';"
        "const src1=panel.querySelector('[data-testid=metadata-input-1]')?.textContent?.trim()??'';"
        "return {aria:panel.getAttribute('aria-label'),"
        "op:document.querySelector('[data-testid=viewer-derivation-operation] strong')?.textContent?.trim()??'',"
        "caption:panel.querySelector('table caption')?.textContent?.trim()??'',"
        "paramRows,src0,src1,"
        "hasApply:Boolean(document.querySelector('[data-testid=viewer-apply-config]')),"
        "hasModel:Boolean(document.querySelector('[data-testid=viewer-metadata-model]')),"
        "hasCopyPrompt:Boolean(document.querySelector('[data-testid=viewer-copy-prompt]')),"
        "titleScrollWidth:title.scrollWidth,titleClientWidth:title.clientWidth,"
        "titleRect:{left:tr.left,right:tr.right,top:tr.top,bottom:tr.bottom},"
        "toolsRect:{left:tools.left,right:tools.right,top:tools.top,bottom:tools.bottom},"
        "chromeRect:{left:chrome.left,right:chrome.right,top:chrome.top,bottom:chrome.bottom}};"
    )
    assert drawer["aria"] == "来源信息", drawer
    assert drawer["op"] == "合入音轨", drawer
    assert drawer["caption"] == "合音参数", drawer
    by_id = {row["testid"]: row["text"] for row in drawer["paramRows"]}
    assert list(by_id.keys()) == [
        "viewer-parameter-mux_mode",
        "viewer-parameter-original_volume",
        "viewer-parameter-audio_volume",
        "viewer-parameter-audio_offset",
        "viewer-parameter-duration_policy",
        "viewer-parameter-output_duration",
        "viewer-parameter-output_size",
    ], drawer
    assert "与原声混合" in by_id["viewer-parameter-mux_mode"], by_id
    assert f"{expected_original_volume_pct}%" in by_id["viewer-parameter-original_volume"], by_id
    assert f"{expected_audio_volume_pct}%" in by_id["viewer-parameter-audio_volume"], by_id
    assert expected_offset_text in by_id["viewer-parameter-audio_offset"], by_id
    assert expected_policy_text in by_id["viewer-parameter-duration_policy"], by_id
    out_dur_val = dom.text_of(automation, "[data-testid=viewer-parameter-output_duration] td")
    assert MUX_DURATION_RE.match(out_dur_val), out_dur_val
    assert "320×180" in by_id["viewer-parameter-output_size"], by_id
    assert "原视频" in drawer["src0"], drawer
    assert "合入音轨" in drawer["src1"], drawer
    assert not drawer["hasApply"] and not drawer["hasModel"] and not drawer["hasCopyPrompt"], drawer
    assert drawer["titleScrollWidth"] <= drawer["titleClientWidth"] + 1, drawer
    assert not rects_overlap(drawer["toolsRect"], drawer["titleRect"]), drawer
    assert not rects_overlap(drawer["chromeRect"], drawer["titleRect"]), drawer
    assert not rects_overlap(drawer["toolsRect"], drawer["chromeRect"]), drawer
    assert_layout_clean(automation, "zh mux source info drawer")
    ctx.capture_scene(automation, "video-editing-08-mux-source-info.png")
    preview = "[data-testid=source-preview]"
    for index, kind in enumerate(("video", "audio")):
        dom.click(automation, f"[data-testid=metadata-input-{index}]")
        dom.wait_selector(automation, preview + " " + kind, f"preview source {kind}")
        dom.click(automation, preview + f" [data-testid=viewer-{kind}-play]")
        wait_for(automation, f"return document.querySelector('{preview} {kind}').currentTime > 0;", f"play source {kind}")
        dom.click(automation, preview + f" [data-testid=viewer-{kind}-play]")
        dom.drag_slider(automation, preview + f" [data-testid=viewer-{kind}-scrubber] .media-scrubber-control", 0.1, 0.6)
        wait_for(automation, f"const m=document.querySelector('{preview} {kind}');return m.paused && Math.abs(m.currentTime/m.duration-0.6)<0.1;", f"seek source {kind}")
        dom.press_escape(automation, preview)
        dom.wait_selector(automation, preview, f"dismiss source {kind}", absent=True)
        assert dom.exists(automation, "[data-testid=viewer-derivation-operation]")
    dom.click(automation, "[data-testid=media-viewer] [aria-label=关闭]")
    dom.wait_selector(automation, "[data-testid=media-viewer]", "mux source info viewer close", absent=True)


def run_video_mux_flow(
    automation: Automation,
    ctx: SuiteContext,
    rd: RemoteDesktopSession,
    project_id: str,
    db_path: Path,
    media_root: Path,
    temp_path: Path,
) -> None:
    """短样本端到端闭环：画布右键合音 → 原位挑音频 → 混音/居中偏移提交 → 右侧单源连线落盘 → 双来源抽屉与播放预览"""
    mux_video_path = temp_path / "mux-source.mp4"
    mux_audio_path = temp_path / "mux-voice.wav"
    make_segmented_mp4(mux_video_path, [("red", 2.0), ("blue", 2.0)], with_audio=True)
    write_wav(mux_audio_path, frequency=660.0, duration_ms=2000, sample_rate=16000)

    source_video_id = dom.add_node_at(automation, "video", 200, 820)
    source_video_asset_id = dom.import_node_media(automation, source_video_id, mux_video_path)
    source_audio_id = dom.add_node_at(automation, "audio", 200, 1020)
    source_audio_asset_id = dom.import_node_media(automation, source_audio_id, mux_audio_path)
    wait_for(
        automation,
        f"const v=document.querySelector('[data-id=\"{source_video_id}\"] video');"
        "return Boolean(v&&v.getAttribute('src')&&v.readyState>=1);",
        "mux short source video ready",
    )
    dom.click(automation, "[data-testid=zoom-fit]")
    dom.wait_viewport_stable(automation, "fit before short mux flow")

    source_video_before = dom.get_node(automation, source_video_id)
    source_audio_before = dom.get_node(automation, source_audio_id)
    source_video_sha = sha256_hex(lookup_asset_disk_path(db_path, media_root, source_video_asset_id))
    source_audio_sha = sha256_hex(lookup_asset_disk_path(db_path, media_root, source_audio_asset_id))

    dom.click_node_action_edit(automation, source_video_id, "mux-audio", rd=rd)
    _wait_mux_modal_ready(automation, "short mux modal")
    wait_for(
        automation,
        "return !document.querySelector('[data-testid=video-mux-mode-mix]').disabled;",
        "mix mode unlocked after audio probe",
    )

    _pick_canvas_audio_in_mux_modal(automation, rd, source_audio_id, "short mux")
    rd.click_selector(automation, "[data-testid=video-mux-mode-mix]")
    wait_for(
        automation,
        "return Boolean(document.querySelector('[data-testid=video-mux-original-volume]'));",
        "original volume slider shown in mix mode",
    )
    # Base UI SliderThumb 将键盘可聚焦的 <input type="range"> 包裹在滑块内部
    automation.eval(
        "const thumb=document.querySelector('[data-testid=video-mux-original-volume]');"
        "const input=thumb?.querySelector('input[type=\"range\"]')??thumb;"
        "input.focus();return true;"
    )
    for _ in range(10):
        rd.press_keycode(KEY_LEFT)
    wait_for(
        automation,
        "return document.querySelector('[data-testid=video-mux-original-volume-input]')?.value==='90';",
        "original volume lowered to 90%",
    )

    rd.click_selector(automation, "[data-testid=video-mux-align-center]")
    wait_for(
        automation,
        "return document.querySelector('[data-testid=video-mux-offset-input]')?.value==='00:01.000'"
        "&&document.querySelector('[data-testid=video-mux-output-duration]')?.textContent?.trim()==='00:04.000'"
        "&&!document.querySelector('[data-testid=video-mux-confirm]')?.disabled;",
        "center offset and match_video duration ready",
    )
    assert_layout_clean(automation, "zh 1280x860 video mux modal")
    ctx.capture_scene(automation, "video-editing-07-mux-modal.png")

    before_map = canvas_entries_by_id(automation, project_id)
    before_edges = set(
        automation.eval("return [...document.querySelectorAll('.react-flow__edge')].map(e=>e.dataset.id);")
    )
    rd.click_selector(automation, "[data-testid=video-mux-confirm]")
    dom.wait_selector(automation, "[data-testid=video-editor-modal]", "short mux modal closed", absent=True)
    dom.wait_selector(automation, "[data-testid=canvas-notice]", "mux queued notice shown", visible=True)

    mux_job = wait_until(
        lambda: next(
            (
                j
                for j in list_project_tasks(automation, project_id)
                if j.get("operation") == "video_mux_audio"
                and j.get("source_node_id") == source_video_id
                and j.get("status") == "succeeded"
            ),
            None,
        ),
        "short video mux job succeeded",
        timeout=30.0,
    )
    output_node_id = str(mux_job["output_node_id"])
    job_id = str(mux_job["id"])
    expected_edge = f"{source_video_id}->{output_node_id}"
    wait_for(
        automation,
        f"return Boolean(document.querySelector('[data-id=\"{output_node_id}\"]'))"
        f"&&Boolean(document.querySelector('.react-flow__edge[data-id=\"{expected_edge}\"]'));",
        "muxed video node and single source reference edge rendered",
    )

    after_map = canvas_entries_by_id(automation, project_id)
    after_edges = set(
        automation.eval("return [...document.querySelectorAll('.react-flow__edge')].map(e=>e.dataset.id);")
    )
    assert len(after_map) == len(before_map) + 1
    assert after_edges - before_edges == {expected_edge}, (before_edges, after_edges)
    out_entry = after_map[output_node_id]
    src_entry = after_map[source_video_id]
    assert out_entry["node"]["name"] == f"{source_video_before['name']} · 合音", out_entry["node"]["name"]
    assert out_entry["node"]["type"] == "video" and out_entry["node"]["type_locked"] is True
    assert out_entry["node"]["media"]["has_derivation"] is True
    assert out_entry["node"]["media"]["has_metadata"] is False
    assert out_entry["x"] >= src_entry["x"] + src_entry["width"] - 0.5
    assert_no_overlap_with(out_entry, list(after_map.values()), "muxed video node overlap")

    assert dom.get_node(automation, source_video_id)["current_asset_id"] == source_video_before["current_asset_id"]
    assert dom.get_node(automation, source_audio_id)["current_asset_id"] == source_audio_before["current_asset_id"]
    assert sha256_hex(lookup_asset_disk_path(db_path, media_root, source_video_asset_id)) == source_video_sha
    assert sha256_hex(lookup_asset_disk_path(db_path, media_root, source_audio_asset_id)) == source_audio_sha

    _verify_mux_derivation_db(
        db_path,
        media_root,
        output_node_id,
        expected_source_node_id=source_video_id,
        expected_source_asset_id=source_video_asset_id,
        expected_audio_asset_id=source_audio_asset_id,
        expected_mode="mix",
        expected_original_volume_pct=90,
        expected_audio_volume_pct=100,
        expected_offset_ms=1000,
        expected_duration_policy="match_video",
    )
    _verify_mux_source_info_drawer(
        automation,
        ctx,
        output_node_id,
        expected_original_volume_pct=90,
        expected_audio_volume_pct=100,
        expected_offset_text="00:01.0",
        expected_policy_text="匹配视频时长",
    )

    open_task_list(automation, rd)
    card_sel = f'[data-testid="task-item-{job_id}"]'
    dom.wait_selector(automation, card_sel, "completed mux job card", visible=True)
    assert dom.text_of(automation, f"{card_sel} [data-testid=task-item-operation]") == "合入音轨"
    rd.click_selector(automation, f"{card_sel} [data-testid=task-item-main]")
    dom.wait_selector(automation, "[data-testid=task-list-popover]", "task list closed after focusing mux node", absent=True)
    wait_for(
        automation,
        f"const sel=[...document.querySelectorAll('.react-flow__node.selected')].map(n=>n.dataset.id);"
        f"return sel.length===1&&sel[0]==={json.dumps(output_node_id)};",
        "clicking completed mux job focused output node",
    )
