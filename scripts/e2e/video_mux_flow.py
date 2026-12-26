"""给视频合入新音轨与双输入衍生来源 E2E 闭环（由 video_editing 套件调用）"""

from __future__ import annotations

import json
from pathlib import Path
import re
import time
from typing import Any

from e2e import db, dom
from e2e.harness import Automation, SuiteContext, wait_for, wait_until
from e2e.i18n_checks import assert_layout_clean
from e2e.media_fixtures import sha256_hex, write_wav
from e2e.remote_desktop import KEY_ESC, KEY_LEFT, RemoteDesktopSession
from e2e.version_branch_flow import node_versions
from e2e.video_trim_flow import (
    RUNNING_PROGRESS_ZH_RE,
    _assert_no_overlap_with,
    _assert_task_list_popover_layout,
    _blobs_count,
    _canvas_entries_by_id,
    _close_task_list,
    _ensure_focus,
    _lookup_asset_disk_path,
    _make_segmented_mp4,
    _open_task_list,
    _rects_overlap,
    _wait_local_job,
)

MUX_ARCHIVE_RE = re.compile(r"-mux\.mp4$")
MUX_DURATION_RE = re.compile(r"^\d{2}:\d{2}\.\d(?:\d{2})?$")


def _assert_video_mux_modal_layout(
    automation: Automation,
    label: str,
    *,
    require_no_deck_scroll: bool = False,
) -> None:
    dom.wait_selector(automation, "[data-testid=video-mux-modal]", f"{label} modal", visible=True)
    assert_layout_clean(automation, label)
    snap = automation.eval(
        """
        const modal = document.querySelector('[data-testid=video-mux-modal]');
        const deck = modal.querySelector('.video-mux-deck');
        const mr = modal.getBoundingClientRect();
        const dr = deck ? deck.getBoundingClientRect() : null;
        const rectOf = (sel) => {
          const el = modal.querySelector(sel);
          if (!el) return null;
          const r = el.getBoundingClientRect();
          return {
            sel, left: r.left, right: r.right, top: r.top, bottom: r.bottom,
            width: r.width, height: r.height,
          };
        };
        const items = [
          '.image-editor-header',
          '[data-testid=video-mux-stage]',
          '[data-testid=video-mux-play-toggle]',
          '[data-testid=video-mux-playhead-clock]',
          '[data-testid=video-mux-output-duration]',
          '[data-testid=video-mux-timeline]',
          '[data-testid=video-mux-choose-audio]',
          '[data-testid=video-mux-mode-replace]',
          '[data-testid=video-mux-mode-mix]',
          '[data-testid=video-mux-offset-input]',
          '[data-testid=video-mux-policy-match_video]',
          '[data-testid=video-mux-policy-loop_audio]',
          '[data-testid=video-mux-policy-shortest]',
          '[data-testid=video-mux-confirm]',
        ].map(rectOf);
        const sliderPairs = [...modal.querySelectorAll('.video-mux-slider-row')].map((row) => {
          const lbl = row.querySelector('.video-mux-slider-label')?.getBoundingClientRect();
          const trk = row.querySelector('.video-mux-slider-track')?.getBoundingClientRect();
          const val = row.querySelector('.video-mux-slider-value')?.getBoundingClientRect();
          return {
            text: row.querySelector('.video-mux-slider-label')?.textContent?.trim() ?? '',
            labelRight: lbl?.right ?? 0,
            trackLeft: trk?.left ?? 0,
            trackRight: trk?.right ?? 0,
            valueLeft: val?.left ?? 0,
          };
        });
        const trackPairs = [...modal.querySelectorAll('.video-mux-track-row')].map((row) => {
          const lbl = row.querySelector('.video-mux-track-label')?.getBoundingClientRect();
          const lane = row.querySelector('.video-mux-track-lane')?.getBoundingClientRect();
          return {
            text: row.querySelector('.video-mux-track-label')?.textContent?.trim() ?? '',
            labelRight: lbl?.right ?? 0,
            laneLeft: lane?.left ?? 0,
          };
        });
        return {
          vw: innerWidth, vh: innerHeight,
          docOverflow: document.documentElement.scrollWidth > innerWidth + 1,
          modal: {
            left: mr.left, right: mr.right, top: mr.top, bottom: mr.bottom,
            sw: modal.scrollWidth, cw: modal.clientWidth,
          },
          deck: dr ? {
            top: dr.top, bottom: dr.bottom,
            sh: deck.scrollHeight, ch: deck.clientHeight,
          } : null,
          items,
          sliderPairs,
          trackPairs,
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
    for pair in snap["sliderPairs"]:
        assert pair["labelRight"] <= pair["trackLeft"] - 0.5, (label, "slider label overlaps track", pair)
        assert pair["trackRight"] <= pair["valueLeft"] - 0.5, (label, "slider track overlaps value", pair)
    if len(snap["sliderPairs"]) >= 2:
        first_left = snap["sliderPairs"][0]["trackLeft"]
        for pair in snap["sliderPairs"][1:]:
            assert abs(pair["trackLeft"] - first_left) <= 1.0, (label, "slider tracks misaligned", snap["sliderPairs"])
    for pair in snap["trackPairs"]:
        assert pair["labelRight"] <= pair["laneLeft"] - 0.5, (label, "track label overlaps lane", pair)
    if len(snap["trackPairs"]) >= 2:
        first_left = snap["trackPairs"][0]["laneLeft"]
        for pair in snap["trackPairs"][1:]:
            assert abs(pair["laneLeft"] - first_left) <= 1.0, (label, "track lanes misaligned", snap["trackPairs"])
    if require_no_deck_scroll:
        deck = snap["deck"]
        assert deck is not None, (label, snap)
        assert deck["sh"] <= deck["ch"] + 1, (label, "deck overflows vertically", deck)
        for item in snap["items"]:
            if item["sel"].startswith("[data-testid=video-mux-policy-"):
                assert item["bottom"] <= deck["bottom"] + 0.5, (label, "policy button cut off below deck", item, deck)


def _wait_mux_modal_ready(automation: Automation, label: str) -> None:
    dom.wait_selector(automation, "[data-testid=video-mux-modal]", f"{label} modal open", visible=True)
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
    dom.context_menu(automation, f'[data-id="{output_node_id}"] .node-main-card')
    dom.wait_selector(automation, "[data-testid=node-context-menu]", "muxed video context menu", visible=True)
    assert not dom.exists(automation, "[data-testid=node-context-save-prompt]")
    assert dom.text_of(automation, "[data-testid=node-context-metadata]") == "来源信息"
    dom.click(automation, "[data-testid=node-context-metadata]")
    dom.wait_selector(automation, "[data-testid=viewer-metadata-panel]", "mux source info drawer", visible=True)
    dom.wait_selector(automation, "[data-testid=viewer-derivation-operation]", "mux derivation op", visible=True)
    time.sleep(0.25)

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
    assert not _rects_overlap(drawer["toolsRect"], drawer["titleRect"]), drawer
    assert not _rects_overlap(drawer["chromeRect"], drawer["titleRect"]), drawer
    assert not _rects_overlap(drawer["toolsRect"], drawer["chromeRect"]), drawer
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


def _run_video_mux_viewer_entry_flow(
    automation: Automation,
    rd: RemoteDesktopSession,
    project_id: str,
    mv_video_id: str,
) -> None:
    """验证大查看器历史版本预览与单视频舞台右键双入口均先关闭查看器再打开合音模态，且静音视频锁定替换"""
    v1_id = str(node_versions(automation, mv_video_id)[0]["id"])
    v1_thumb = f'[data-version-id="{v1_id}"] .version-thumbnail-select'
    jobs_before = len(dom.mygo_call(automation, "MediaJobs.ListProjectJobs", project_id))

    if not dom.exists(automation, f"[data-testid=version-strip-{mv_video_id}]"):
        dom.click(automation, f"[data-testid=version-trigger-{mv_video_id}]")
        dom.wait_selector(automation, f"[data-testid=version-strip-{mv_video_id}]", "mv version strip for mux", visible=True)
    dom.wait_selector(automation, v1_thumb, "V1 thumbnail for mux", visible=True)
    dom.context_menu(automation, v1_thumb)
    dom.wait_selector(automation, "[data-testid=version-context-preview]", "version context preview for mux", visible=True)
    dom.click(automation, "[data-testid=version-context-preview]")
    dom.wait_selector(automation, "[data-testid=viewer-mux-audio-button]", "viewer mux orb", visible=True)
    orb_ids = automation.eval(
        "return [...document.querySelectorAll('[data-testid=viewer-stage-tools] button[data-testid]')]"
        ".map(el=>el.dataset.testid);"
    )
    trim_idx = orb_ids.index("viewer-trim-video-button")
    speed_idx = orb_ids.index("viewer-speed-video-button")
    assert speed_idx == trim_idx + 1 and orb_ids[speed_idx + 1] == "viewer-mux-audio-button", orb_ids

    rd.click_selector(automation, "[data-testid=viewer-mux-audio-button]")
    dom.wait_selector(automation, "[data-testid=media-viewer]", "viewer closed before mux modal (orb)", absent=True)
    _wait_mux_modal_ready(automation, "viewer orb mux modal")
    dom.wait_selector(automation, "[data-testid=video-mux-source-no-audio]", "silent historical V1 hint", visible=True)
    assert automation.eval("return document.querySelector('[data-testid=video-mux-mode-mix]').disabled;") is True
    rd.press_keycode(KEY_ESC)
    dom.wait_selector(automation, "[data-testid=video-mux-modal]", "mux modal closed from orb", absent=True)

    if not dom.exists(automation, f"[data-testid=version-strip-{mv_video_id}]"):
        dom.click(automation, f"[data-testid=version-trigger-{mv_video_id}]")
        dom.wait_selector(automation, f"[data-testid=version-strip-{mv_video_id}]", "mv version strip reopened for mux", visible=True)
    dom.context_menu(automation, v1_thumb)
    dom.click(automation, "[data-testid=version-context-preview]")
    dom.wait_selector(automation, "[data-testid=media-viewer-stage]", "viewer stage reopened for mux", visible=True)
    stage_rect = dom.rect_of(automation, "[data-testid=media-viewer-stage]")
    dom.context_menu(
        automation,
        "[data-testid=media-viewer-stage]",
        client_point=(stage_rect["left"] + stage_rect["width"] * 0.5, stage_rect["top"] + stage_rect["height"] * 0.45),
    )
    dom.wait_selector(automation, "[data-testid=viewer-stage-mux-audio]", "viewer stage mux item", visible=True)
    stage_ids = automation.eval(
        "return [...document.querySelectorAll('[data-testid=viewer-stage-menu] [role=menuitem]')]"
        ".map(el=>el.dataset.testid);"
    )
    stage_trim_idx = stage_ids.index("viewer-stage-trim-video")
    stage_speed_idx = stage_ids.index("viewer-stage-speed-video")
    assert stage_speed_idx == stage_trim_idx + 1 and stage_ids[stage_speed_idx + 1] == "viewer-stage-mux-audio", stage_ids

    rd.click_selector(automation, "[data-testid=viewer-stage-mux-audio]")
    dom.wait_selector(automation, "[data-testid=media-viewer]", "viewer closed before mux modal (stage)", absent=True)
    _wait_mux_modal_ready(automation, "viewer stage mux modal")
    rd.press_keycode(KEY_ESC)
    dom.wait_selector(automation, "[data-testid=video-mux-modal]", "mux modal closed from stage", absent=True)
    assert len(dom.mygo_call(automation, "MediaJobs.ListProjectJobs", project_id)) == jobs_before


def _run_video_mux_short_e2e_flow(
    automation: Automation,
    ctx: SuiteContext,
    rd: RemoteDesktopSession,
    project_id: str,
    db_path: Path,
    media_root: Path,
    temp_path: Path,
) -> None:
    """短样本端到端闭环：画布右键合音 → 原位挑音频 → 混音/居中偏移提交 → 右侧单源连线落盘 → 双来源抽屉与任务聚焦"""
    mux_video_path = temp_path / "mux-source.mp4"
    mux_audio_path = temp_path / "mux-voice.wav"
    _make_segmented_mp4(mux_video_path, [("red", 2.0), ("blue", 2.0)], with_audio=True)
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
    source_video_sha = sha256_hex(_lookup_asset_disk_path(db_path, media_root, source_video_asset_id))
    source_audio_sha = sha256_hex(_lookup_asset_disk_path(db_path, media_root, source_audio_asset_id))

    dom.context_menu(automation, f'[data-id="{source_video_id}"] .node-main-card')
    dom.wait_selector(automation, "[data-testid=node-context-mux-audio]", "canvas mux menu item", visible=True)
    rd.click_selector(automation, "[data-testid=node-context-mux-audio]")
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
    # Base UI SliderThumb wraps the keyboard-focusable <input type="range"> inside the thumb element
    automation.eval(
        "const thumb=document.querySelector('[data-testid=video-mux-original-volume]');"
        "const input=thumb?.querySelector('input[type=\"range\"]')??thumb;"
        "input.focus();return true;"
    )
    for _ in range(10):
        rd.press_keycode(KEY_LEFT)
    wait_for(
        automation,
        "return document.querySelector('[data-testid=video-mux-original-volume-value]')?.textContent?.trim()==='90%';",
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
    _assert_video_mux_modal_layout(automation, "zh 1280x860 video mux modal")
    ctx.capture_scene(automation, "video-editing-07-mux-modal.png")

    before_map = _canvas_entries_by_id(automation, project_id)
    before_edges = set(
        automation.eval("return [...document.querySelectorAll('.react-flow__edge')].map(e=>e.dataset.id);")
    )
    rd.click_selector(automation, "[data-testid=video-mux-confirm]")
    dom.wait_selector(automation, "[data-testid=video-mux-modal]", "short mux modal closed", absent=True)
    dom.wait_selector(automation, "[data-testid=canvas-notice]", "mux queued notice shown", visible=True)

    mux_job = wait_until(
        lambda: next(
            (
                j
                for j in dom.mygo_call(automation, "MediaJobs.ListProjectJobs", project_id)
                if j.get("operation") == "video_mux_audio"
                and j.get("source_asset_id") == source_video_asset_id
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

    after_map = _canvas_entries_by_id(automation, project_id)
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
    _assert_no_overlap_with(out_entry, list(after_map.values()), "muxed video node overlap")

    # 原视频与原音频节点及磁盘文件保持不变
    assert dom.get_node(automation, source_video_id)["current_asset_id"] == source_video_before["current_asset_id"]
    assert dom.get_node(automation, source_audio_id)["current_asset_id"] == source_audio_before["current_asset_id"]
    assert sha256_hex(_lookup_asset_disk_path(db_path, media_root, source_video_asset_id)) == source_video_sha
    assert sha256_hex(_lookup_asset_disk_path(db_path, media_root, source_audio_asset_id)) == source_audio_sha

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

    _open_task_list(automation, rd)
    card_sel = f'[data-testid="local-job-item-{job_id}"]'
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


def _run_video_mux_stress_progress_and_cancel_flow(
    automation: Automation,
    ctx: SuiteContext,
    rd: RemoteDesktopSession,
    project_id: str,
    db_path: Path,
    temp_path: Path,
    stress_video_id: str,
) -> None:
    """长耗时重编码样本（shortest 截短 45s 720p）：验证 TaskListPopover 实时进度与取消零残留"""
    long_wav_path = temp_path / "mux-long-42s.wav"
    write_wav(long_wav_path, frequency=330.0, duration_ms=42000, sample_rate=8000)
    long_audio_id = dom.add_node_at(automation, "audio", 200, 1180)
    long_audio_asset_id = dom.import_node_media(automation, long_audio_id, long_wav_path)
    dom.click(automation, "[data-testid=zoom-fit]")
    dom.wait_viewport_stable(automation, "fit before stress mux cancel test")

    stress_asset_id = str(dom.get_node(automation, stress_video_id)["current_asset_id"])
    media_jobs_tmp = db_path.parent / "tmp" / "media-jobs"
    blobs_before = _blobs_count(db_path)
    nodes_before = len(_canvas_entries_by_id(automation, project_id))

    dom.context_menu(automation, f'[data-id="{stress_video_id}"] .node-main-card')
    dom.wait_selector(automation, "[data-testid=node-context-mux-audio]", "canvas mux item for stress video", visible=True)
    rd.click_selector(automation, "[data-testid=node-context-mux-audio]")
    _wait_mux_modal_ready(automation, "stress mux modal")
    _pick_canvas_audio_in_mux_modal(automation, rd, long_audio_id, "stress mux")
    rd.click_selector(automation, "[data-testid=video-mux-policy-shortest]")
    wait_for(
        automation,
        "return !document.querySelector('[data-testid=video-mux-confirm]')?.disabled;",
        "stress mux shortest submit enabled",
    )
    rd.click_selector(automation, "[data-testid=video-mux-confirm]")
    dom.wait_selector(automation, "[data-testid=video-mux-modal]", "stress mux modal closed", absent=True)

    assert automation.eval(
        f"return document.querySelector('[data-id=\"{stress_video_id}\"] .canvas-node')?.dataset.taskLocked!=='true';"
    ), "video_mux_audio must not lock source video node"

    _open_task_list(automation, rd)
    dom.wait_selector(automation, "[data-testid=task-summary-active]", "active summary badge for mux", visible=True)
    running_job = wait_until(
        lambda: next(
            (
                j
                for j in dom.mygo_call(automation, "MediaJobs.ListProjectJobs", project_id)
                if j.get("operation") == "video_mux_audio"
                and j.get("source_asset_id") == stress_asset_id
                and j.get("status") == "running"
                and float(j.get("progress", 0)) > 0
            ),
            None,
        ),
        "stress mux job running with progress > 0",
        timeout=15.0,
        interval=0.08,
    )
    running_job_id = str(running_job["id"])
    card_sel = f'[data-testid="local-job-item-{running_job_id}"]'
    dom.wait_selector(automation, card_sel, "running mux job card", visible=True)
    assert dom.text_of(automation, f"{card_sel} [data-testid=task-item-operation]") == "合入音轨"
    progress_val = wait_until(
        lambda: automation.eval(
            f"const c=document.querySelector({json.dumps(card_sel)});"
            "if(!c||c.dataset.jobStatus!=='running')return null;"
            "const bar=c.querySelector('[role=progressbar]');"
            "const v=Number(bar?.getAttribute('aria-valuenow'));"
            "const chip=c.textContent||'';"
            "return (Number.isFinite(v)&&v>=1&&v<=99&&chip.includes('%'))?{v,chip}:null;"
        ),
        "mux running progressbar updating",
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
    _assert_task_list_popover_layout(automation, "zh 1280x860 task list mux running")
    ctx.capture_scene(automation, "video-editing-09-mux-task-running.png")

    rd.click_selector(automation, f'[data-testid="local-job-cancel-{running_job_id}"]')
    _wait_local_job(automation, project_id, running_job_id, lambda j: j.get("status") == "cancelled", "mux job cancelled")
    dom.wait_selector(automation, "[data-testid=task-summary-active]", "active summary cleared after mux cancel", absent=True)
    leftover = list(media_jobs_tmp.iterdir()) if media_jobs_tmp.exists() else []
    assert leftover == [], f"expected zero leftover temp entries after mux cancel, got {leftover}"
    assert len(_canvas_entries_by_id(automation, project_id)) == nodes_before
    assert _blobs_count(db_path) == blobs_before
    _close_task_list(automation, rd)


def _run_narrow_locale_mux_flow(
    automation: Automation,
    env: dict[str, str],
    ctx: SuiteContext,
    temp_path: Path,
    *,
    locale_tag: str,
) -> None:
    """在 860×560 窄视口验证 en / zh-Hans 混音态下音量标签零重叠且时长策略三按钮完整呈现在首屏"""
    dom.create_project(automation, f"Video Mux Narrow {locale_tag}")
    dom.wait_selector(automation, "[data-testid=toolbar-add]", "narrow mux canvas toolbar ready")

    video_path = temp_path / f"narrow-mux-{locale_tag}.mp4"
    audio_path = temp_path / f"narrow-mux-{locale_tag}.wav"
    _make_segmented_mp4(video_path, [("red", 2.0), ("blue", 2.0)], with_audio=True)
    write_wav(audio_path, frequency=520.0, duration_ms=2000, sample_rate=16000)

    video_id = dom.add_node_at(automation, "video", 180, 180)
    dom.import_node_media(automation, video_id, video_path)
    audio_id = dom.add_node_at(automation, "audio", 180, 360)
    dom.import_node_media(automation, audio_id, audio_path)
    wait_for(
        automation,
        f"const v=document.querySelector('[data-id=\"{video_id}\"] video');"
        "return Boolean(v&&v.getAttribute('src')&&v.readyState>=1);",
        f"{locale_tag} narrow mux video ready",
    )

    with RemoteDesktopSession(env) as rd:
        _ensure_focus(automation, rd)
        dom.context_menu(automation, f'[data-id="{video_id}"] .node-main-card')
        dom.wait_selector(automation, "[data-testid=node-context-mux-audio]", f"{locale_tag} narrow mux menu", visible=True)
        rd.click_selector(automation, "[data-testid=node-context-mux-audio]")
        _wait_mux_modal_ready(automation, f"{locale_tag} narrow mux modal")
        wait_for(
            automation,
            "return !document.querySelector('[data-testid=video-mux-mode-mix]').disabled;",
            f"{locale_tag} narrow mix unlocked",
        )
        _pick_canvas_audio_in_mux_modal(automation, rd, audio_id, f"{locale_tag} narrow mux")
        rd.click_selector(automation, "[data-testid=video-mux-mode-mix]")
        wait_for(
            automation,
            "return Boolean(document.querySelector('[data-testid=video-mux-original-volume]'));",
            f"{locale_tag} narrow mix sliders visible",
        )
        _assert_video_mux_modal_layout(
            automation,
            f"{locale_tag} 860x560 mux modal (mix)",
            require_no_deck_scroll=True,
        )
        ctx.capture_scene(automation, f"video-editing-mux-narrow-{locale_tag}.png")
        rd.press_keycode(KEY_ESC)
        dom.wait_selector(automation, "[data-testid=video-mux-modal]", f"{locale_tag} narrow mux modal closed", absent=True)


def _run_video_mux_flow(
    automation: Automation,
    ctx: SuiteContext,
    rd: RemoteDesktopSession,
    project_id: str,
    db_path: Path,
    media_root: Path,
    temp_path: Path,
    mv_video_id: str,
    stress_video_id: str,
) -> None:
    _run_video_mux_viewer_entry_flow(automation, rd, project_id, mv_video_id)
    _run_video_mux_short_e2e_flow(automation, ctx, rd, project_id, db_path, media_root, temp_path)
    _run_video_mux_stress_progress_and_cancel_flow(
        automation, ctx, rd, project_id, db_path, temp_path, stress_video_id,
    )
