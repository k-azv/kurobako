"""领域套件 11：视频抽帧、截取视频片段、音频淡入淡出、视频变速/倒放、合入新音轨、标题与字幕、图片水印及单实例 en 860×560 窄视口烟测"""

from __future__ import annotations

import json
import os
from pathlib import Path
import re
import time
from typing import Any

from e2e import db, dom
from e2e.audio_fade_flow import run_audio_fade_flow
from e2e.harness import (
    CAP_FONTCONFIG,
    CAP_TRUSTED_INPUT,
    Automation,
    SuiteContext,
    isolated_desktop,
    run_in_desktop,
    wait_for,
)
from e2e.i18n_checks import assert_layout_clean, assert_no_cjk
from e2e.media_editor_helpers import (
    PALETTE,
    assert_no_overlap_with,
    canvas_entries_by_id,
    ensure_focus,
    list_project_tasks,
    lookup_asset_disk_path,
    lookup_node_asset_disk_info,
    make_segmented_mp4,
)
from e2e.media_fixtures import decode_png_rgba, sha256_hex, write_wav
from e2e.remote_desktop import KEY_ESC, KEY_Z, RemoteDesktopSession
from e2e.video_mux_flow import run_video_mux_flow
from e2e.video_overlay_text_flow import run_video_overlay_text_flow
from e2e.video_speed_flow import run_video_speed_flow
from e2e.video_trim_flow import (
    run_local_job_progress_cancel_quit_and_undo_flow,
    run_video_trim_viewer_and_canvas_flow,
)
from e2e.video_watermark_flow import run_video_watermark_flow

REQUIRED_CAPABILITIES: tuple[str, ...] = (CAP_TRUSTED_INPUT, CAP_FONTCONFIG)

VIS_TRIGGER = "[data-testid=canvas-connection-visibility-trigger]"
VIS_MENU = "[data-testid=canvas-connection-visibility-menu]"
VIS_ALL = "[data-testid=canvas-connection-visibility-all]"
VIS_HIDDEN = "[data-testid=canvas-connection-visibility-hidden]"

ARCHIVE_TS_RE = re.compile(r"-frame-\d{2}m\d{2}s\d{3}ms\.png$")


def _classify_color(rgba: tuple[int, int, int, int]) -> str:
    r, g, b, a = rgba
    assert a == 255, f"extracted video frame pixel should be opaque, got alpha={a}"
    best_name, best_dist = min(
        ((name, (r - wr) ** 2 + (g - wg) ** 2 + (b - wb) ** 2) for name, (wr, wg, wb) in PALETTE.items()),
        key=lambda item: item[1],
    )
    assert best_dist <= 35**2 * 3, f"pixel rgb=({r},{g},{b}) too far from palette (best={best_name}, dist2={best_dist})"
    return best_name


def _select_visibility(
    automation: Automation, rd: RemoteDesktopSession, item: str, label: str
) -> None:
    rd.click_selector(automation, VIS_TRIGGER)
    dom.wait_selector(automation, VIS_MENU, "connection visibility menu", visible=True)
    rd.click_selector(automation, item)
    dom.wait_selector(automation, VIS_MENU, "connection visibility menu close", absent=True)
    wait_for(
        automation,
        f"return document.querySelector({json.dumps(VIS_TRIGGER)})?.getAttribute('aria-label')==={json.dumps(label)};",
        f"connection visibility {label}",
    )


def _install_edge_reveal_probe(automation: Automation, edge_ids: list[str] | None = None, *, source_prefix: str | None = None) -> None:
    automation.eval(
        f"const tracked={json.dumps(edge_ids)};"
        f"const prefix={json.dumps(source_prefix)};"
        "const probes={};"
        "const record=(el)=>{const id=el.getAttribute('data-id');"
        "if(!id)return;"
        "if(tracked&&!tracked.includes(id))return;"
        "if(prefix&&!id.startsWith(prefix))return;"
        "const recent=el.classList.contains('is-recently-created'),"
        "fading=el.classList.contains('is-recently-created-fading');"
        "if(!recent&&!fading)return;"
        "const p=probes[id]||(probes[id]={edgeId:id,seen:null,fadingAt:null,gone:null});"
        "if(p.seen===null)p.seen=performance.now();"
        "if(fading&&p.fadingAt===null)p.fadingAt=performance.now();};"
        "const check=()=>{const alive=new Set();"
        "for(const el of document.querySelectorAll('.react-flow__edge')){const id=el.getAttribute('data-id');if(id)alive.add(id);record(el);}"
        "for(const p of Object.values(probes)){if(p.seen!==null&&p.gone===null&&!alive.has(p.edgeId)){p.gone=performance.now();}}};"
        "const mo=new MutationObserver(check);"
        "window.__videoEdgeProbe={probes,mo,tracked};"
        "mo.observe(document.body,{subtree:true,childList:true,attributes:true,attributeFilter:['class']});"
        "check();return true;"
    )


def _wait_edge_reveal_probes(automation: Automation, expected_ids: list[str], label: str) -> dict[str, dict[str, Any]]:
    wait_for(
        automation,
        "const s=window.__videoEdgeProbe;"
        f"const ids={json.dumps(expected_ids)};"
        "return Boolean(s&&ids.every(id=>s.probes[id]&&s.probes[id].gone!==null));",
        label,
        timeout=6.0,
        interval=0.03,
    )
    probes = automation.eval(
        "const s=window.__videoEdgeProbe;if(!s)return null;s.mo.disconnect();"
        "delete window.__videoEdgeProbe;return s.probes;"
    )
    assert probes is not None, label
    for edge_id in expected_ids:
        probe = probes[edge_id]
        assert probe["fadingAt"] is not None and float(probe["fadingAt"]) > float(probe["seen"]), (label, probe)
        assert 950 <= float(probe["fadingAt"]) - float(probe["seen"]) <= 1900, (label, probe)
        assert 80 <= float(probe["gone"]) - float(probe["fadingAt"]) <= 700, (label, probe)
    return probes


def _hover_open_submenu(automation: Automation, rd: RemoteDesktopSession, trigger_sel: str, menu_sel: str, label: str) -> None:
    dom.wait_selector(automation, trigger_sel, label, visible=True)
    rect = dom.rect_of(automation, trigger_sel)
    rd.move_pointer(automation, rect["left"] + rect["width"] * 0.5, rect["top"] + rect["height"] * 0.5)
    dom.wait_selector(automation, menu_sel, f"{label} popup", visible=True)


def _click_slider_at(automation: Automation, selector: str, fraction: float) -> None:
    automation.eval(
        f"const el=document.querySelector({json.dumps(selector)});if(!el)throw new Error('missing '+{json.dumps(selector)});"
        f"const r=el.getBoundingClientRect(),x=r.left+r.width*{fraction},y=r.top+r.height/2;"
        "const b={bubbles:true,cancelable:true,view:window,button:0,pointerId:1,pointerType:'mouse',isPrimary:true};"
        "el.dispatchEvent(new PointerEvent('pointerdown',{...b,buttons:1,clientX:x,clientY:y}));"
        "await new Promise(res=>requestAnimationFrame(res));"
        "el.dispatchEvent(new PointerEvent('pointerup',{...b,buttons:0,clientX:x,clientY:y}));return true;"
    )


def _assert_control_hit_testable(automation: Automation, selector: str, label: str) -> None:
    """用 elementFromPoint 确认窄视口关键按钮在视口内且未被遮挡"""
    result = automation.eval(
        f"const el=document.querySelector({json.dumps(selector)});"
        "if(!el)return {ok:false,reason:'missing'};"
        "const r=el.getBoundingClientRect();"
        "if(r.width<=0||r.height<=0)return {ok:false,reason:'zero-size',rect:r.toJSON()};"
        "if(r.left<-0.5||r.top<-0.5||r.right>innerWidth+0.5||r.bottom>innerHeight+0.5)"
        "return {ok:false,reason:'offscreen',rect:r.toJSON(),vw:innerWidth,vh:innerHeight};"
        "const cx=r.left+r.width/2,cy=r.top+r.height/2;"
        "const hit=document.elementFromPoint(cx,cy);"
        "const ok=Boolean(hit&&(hit===el||el.contains(hit)));"
        "return {ok,reason:ok?'ok':'occluded',hitTag:hit?.tagName,hitTestId:hit?.getAttribute('data-testid')};"
    )
    assert result and result["ok"], (label, selector, result)


def _verify_extracted_png(
    db_path: Path,
    media_root: Path,
    node_id: str,
    *,
    expected_color: str,
    expected_mode: str,
    expected_source_asset_id: str,
    expected_ts_range: tuple[int, int] | None = None,
    expected_size: tuple[int, int] = (320, 180),
) -> dict[str, Any]:
    info = lookup_node_asset_disk_info(db_path, media_root, node_id)
    assert info["mime_type"] == "image/png", info
    assert info["operation"] == "video_extract_frame", info
    assert info["input_kind"] == "video" and info["input_role"] == "source", info
    assert info["input_asset_id"] == expected_source_asset_id, info

    asset_name = str(info["asset_name"])
    if expected_mode == "first":
        assert asset_name.endswith("-frame-first.png"), asset_name
    elif expected_mode == "last":
        assert asset_name.endswith("-frame-last.png"), asset_name
    else:
        assert ARCHIVE_TS_RE.search(asset_name), asset_name

    params = json.loads(info["params_json"])
    assert params["mode"] == expected_mode, params
    assert (params["source_width"], params["source_height"]) == expected_size, params
    assert (params["output_width"], params["output_height"]) == expected_size, params
    if expected_mode == "first":
        assert params["timestamp_ms"] == 0, params
    elif expected_ts_range is not None:
        lo, hi = expected_ts_range
        assert lo <= params["timestamp_ms"] <= hi, params
    elif expected_mode == "current":
        assert 2000 <= params["timestamp_ms"] < 7000, params
    else:
        assert 7000 <= params["timestamp_ms"] <= params["duration_ms"], params

    raw = info["disk_path"].read_bytes()
    w, h, rgba = decode_png_rgba(raw)
    assert (w, h) == expected_size, (w, h, expected_size)
    cx, cy = w // 2, h // 2
    off = (cy * w + cx) * 4
    color = _classify_color((rgba[off], rgba[off + 1], rgba[off + 2], rgba[off + 3]))
    assert color == expected_color, f"{node_id} mode={expected_mode} color={color}, want {expected_color}, params={params}"
    info["params"] = params
    return info


def _run_canvas_submenu_flow(
    automation: Automation,
    rd: RemoteDesktopSession,
    project_id: str,
    db_path: Path,
    media_root: Path,
    video_id: str,
    source_asset_id: str,
    source_sha: str,
    source_name: str,
    source_before: dict[str, Any],
) -> tuple[str, str]:
    dom.context_menu(automation, f'[data-id="{video_id}"] .node-main-card')
    dom.wait_selector(automation, "[data-testid=node-context-menu]", "slimmed video context menu", visible=True)
    assert not dom.exists(automation, "[data-testid=node-context-extract-frame]")
    rd.press_keycode(KEY_ESC)
    dom.wait_selector(automation, "[data-testid=node-context-menu]", "context menu dismissed", absent=True)

    dom.open_node_action_extract_frame_menu(automation, video_id, rd=rd)
    assert dom.text_of(automation, "[data-testid=node-action-bar-extract-frame-current-time]") == "00:00.0"
    rd.press_keycode(KEY_ESC)
    dom.wait_selector(automation, "[data-testid=node-action-bar-extract-frame-menu]", "extract menu dismissed", absent=True)

    _select_visibility(automation, rd, VIS_HIDDEN, "连线显示：全部隐藏")

    automation.eval(f"document.querySelector('[data-id=\"{video_id}\"] video').muted=true;return true;")
    dom.click(automation, f"[data-testid=video-play-{video_id}]")
    wait_for(
        automation,
        f"const v=document.querySelector('[data-id=\"{video_id}\"] video');"
        "return !v.paused&&v.readyState>=2;",
        "inline video playing",
    )
    dom.wait_selector(automation, f"[data-testid=video-scrubber-{video_id}]", "inline video scrubber", visible=True)
    _click_slider_at(automation, f'[data-testid="video-scrubber-{video_id}"] .media-scrubber-control', 0.35)
    wait_for(
        automation,
        f"const v=document.querySelector('[data-id=\"{video_id}\"] video');"
        "return !v.seeking&&v.currentTime>=2.0&&v.currentTime<6.5;",
        "inline video seeked into green segment",
    )
    dom.click(automation, f"[data-testid=video-play-{video_id}]")
    wait_for(
        automation,
        f"return document.querySelector('[data-id=\"{video_id}\"] video').paused;",
        "inline video paused",
    )
    paused_sec = float(automation.eval(f"return document.querySelector('[data-id=\"{video_id}\"] video').currentTime;"))
    assert 2.0 <= paused_sec < 7.0, paused_sec

    before_map = canvas_entries_by_id(automation, project_id)
    dom.open_node_action_extract_frame_menu(automation, video_id, rd=rd)
    shown_time = dom.text_of(automation, "[data-testid=node-action-bar-extract-frame-current-time]")
    assert shown_time.startswith(("00:02.", "00:03.", "00:04.", "00:05.", "00:06.")), shown_time

    _install_edge_reveal_probe(automation, source_prefix=f"{video_id}->")
    rd.click_selector(automation, "[data-testid=node-action-bar-extract-frame-current]")
    wait_for(
        automation,
        "return document.querySelectorAll('.react-flow__node').length===2"
        "&&Boolean(document.querySelector('[data-testid=canvas-notice]'));",
        "current frame node and notice created",
    )
    after_cur = canvas_entries_by_id(automation, project_id)
    cur_id = next(nid for nid in after_cur if nid not in before_map)
    cur_entry = after_cur[cur_id]
    source_entry = after_cur[video_id]
    assert cur_entry["node"]["name"] == f"{source_name} · 抽帧", cur_entry["node"]["name"]
    assert cur_entry["node"]["type"] == "image" and cur_entry["node"]["type_locked"] is True
    assert cur_entry["node"]["media"]["has_derivation"] is True and cur_entry["node"]["media"]["has_metadata"] is False
    assert cur_entry["x"] >= source_entry["x"] + source_entry["width"] - 0.5
    assert_no_overlap_with(cur_entry, list(after_cur.values()), "canvas current frame overlap")
    assert not dom.exists(automation, "[data-testid=node-configuration-dock]")
    assert dom.mygo_call(automation, "Generation.GetProjectTasksSnapshot", project_id, 50)["list_tasks"] == []

    _wait_edge_reveal_probes(automation, [f"{video_id}->{cur_id}"], "canvas hidden current-frame edge reveal")
    wait_for(automation, "return document.querySelectorAll('.react-flow__edge').length===0;", "edge hidden after reveal")

    notice_text = dom.text_of(automation, "[data-testid=canvas-notice]")
    assert notice_text == f"已创建抽帧节点「{source_name} · 抽帧」", notice_text
    assert automation.eval("return document.querySelector('[data-testid=canvas-notice]')?.tagName;") == "BUTTON"
    rd.click_selector(automation, f'[data-id="{video_id}"] .node-main-card')
    if dom.exists(automation, "[data-testid=node-configuration-dock]"):
        dom.close_config(automation)
    rd.click_selector(automation, "[data-testid=canvas-notice]")
    wait_for(
        automation,
        f"const sel=[...document.querySelectorAll('.react-flow__node.selected')].map(n=>n.dataset.id);"
        f"return sel.length===1&&sel[0]==={json.dumps(cur_id)};",
        "clicking extract frame notice selects new node",
    )
    assert not dom.exists(automation, "[data-testid=node-configuration-dock]")

    _verify_extracted_png(
        db_path, media_root, cur_id,
        expected_color="green", expected_mode="current", expected_source_asset_id=source_asset_id,
    )

    dom.open_node_action_extract_frame_menu(automation, video_id, rd=rd)
    rd.click_selector(automation, "[data-testid=node-action-bar-extract-frame-first]")
    wait_for(
        automation,
        "return document.querySelectorAll('.react-flow__node').length===3;",
        "first frame node created",
    )
    after_first = canvas_entries_by_id(automation, project_id)
    first_id = next(nid for nid in after_first if nid not in after_cur)
    first_entry = after_first[first_id]
    assert first_entry["node"]["name"] == f"{source_name} · 首帧", first_entry["node"]["name"]
    assert first_entry["x"] >= source_entry["x"] + source_entry["width"] - 0.5
    assert_no_overlap_with(first_entry, list(after_first.values()), "canvas first frame overlap")
    _verify_extracted_png(
        db_path, media_root, first_id,
        expected_color="red", expected_mode="first", expected_source_asset_id=source_asset_id,
    )

    assert dom.mygo_call(automation, "Generation.GetProjectTasksSnapshot", project_id, 50)["list_tasks"] == []
    source_after = dom.get_node(automation, video_id)
    for key in ("current_asset_id", "selected_version_id", "version_count", "node_references"):
        assert source_after[key] == source_before[key], (key, source_before[key], source_after[key])
    assert sha256_hex(lookup_asset_disk_path(db_path, media_root, source_asset_id)) == source_sha
    return cur_id, first_id


def _run_viewer_multiversion_flow(
    automation: Automation,
    rd: RemoteDesktopSession,
    project_id: str,
    db_path: Path,
    media_root: Path,
    v1_path: Path,
    v2_path: Path,
) -> tuple[str, str, str, str]:
    # 直接导入并写入 generation_versions 秒建双版本夹具，替代两轮假云端文生视频
    mv_video_id = dom.add_node_at(automation, "video", 180, 560)
    v1_asset_id = dom.import_node_media(automation, mv_video_id, v1_path)
    temp_v2_node = dom.add_node_at(automation, "video", 520, 560)
    v2_asset_id = dom.import_node_media(automation, temp_v2_node, v2_path)
    versions = db.insert_generation_versions(db_path, mv_video_id, [v1_asset_id, v2_asset_id])
    v1_id = str(versions[0]["id"])
    v2_id = str(versions[1]["id"])
    dom.mygo_call(automation, "Nodes.SelectNodeVersion", mv_video_id, v2_id)
    dom.node_context(automation, temp_v2_node, "node-context-delete")
    dom.wait_selector(automation, f'[data-id="{temp_v2_node}"]', "temp v2 video removed", absent=True)

    v1_sha = sha256_hex(lookup_asset_disk_path(db_path, media_root, v1_asset_id))
    v2_sha = sha256_hex(lookup_asset_disk_path(db_path, media_root, v2_asset_id))
    tasks_before = len(list_project_tasks(automation, project_id))
    mv_before = dom.get_node(automation, mv_video_id)
    assert mv_before["selected_version_id"] == v2_id and mv_before["current_asset_id"] == v2_asset_id

    dom.click(automation, "[data-testid=zoom-fit]")
    dom.wait_viewport_stable(automation, "fit before multi-version viewer")
    _select_visibility(automation, rd, VIS_HIDDEN, "连线显示：全部隐藏")

    dom.wait_selector(automation, f"[data-testid=version-trigger-{mv_video_id}]", "mv version trigger", visible=True)
    dom.click(automation, f"[data-testid=version-trigger-{mv_video_id}]")
    dom.wait_selector(automation, f"[data-testid=version-strip-{mv_video_id}]", "mv version strip", visible=True)
    v1_thumb = f'[data-version-id="{v1_id}"] .version-thumbnail-select'
    dom.wait_selector(automation, v1_thumb, "V1 version thumbnail", visible=True)
    dom.context_menu(automation, v1_thumb)
    dom.wait_selector(automation, "[data-testid=version-context-preview]", "version context preview item", visible=True)
    dom.click(automation, "[data-testid=version-context-preview]")
    dom.wait_selector(automation, "[data-testid=media-viewer]", "viewer opened on historical V1", visible=True)
    dom.wait_selector(automation, "[data-testid=viewer-extract-frame-button]", "viewer extract frame orb", visible=True)
    wait_for(
        automation,
        "const s=document.querySelector('[data-testid=viewer-version-status]')?.textContent??'';"
        "return s.includes('V1')&&!document.querySelector('[data-testid=viewer-version-selected]');",
        "viewer shows historical V1 (unselected)",
    )
    wait_for(
        automation,
        "const v=document.querySelector('[data-testid=media-viewer] video');"
        "return Boolean(v&&v.readyState>=1);",
        "viewer V1 video ready",
    )

    automation.eval("document.querySelector('[data-testid=media-viewer] video').muted=true;return true;")
    dom.click(automation, "[data-testid=viewer-video-play]")
    wait_for(
        automation,
        "const v=document.querySelector('[data-testid=media-viewer] video');"
        "return !v.paused&&v.readyState>=2;",
        "viewer V1 playing",
    )
    _click_slider_at(automation, "[data-testid=viewer-video-scrubber] .media-scrubber-control", 0.30)
    wait_for(
        automation,
        "const v=document.querySelector('[data-testid=media-viewer] video');"
        "return !v.seeking&&v.currentTime>=2.0&&v.currentTime<6.0;",
        "viewer V1 seeked into green segment",
    )
    rd.click_selector(automation, "[data-testid=viewer-extract-frame-button]")
    dom.wait_selector(automation, "[data-testid=viewer-extract-frame-menu]", "viewer orb extract menu", visible=True)
    assert not automation.eval("return document.querySelector('[data-testid=media-viewer] video').paused;"), (
        "opening viewer extract-frame orb menu must not pause playback"
    )
    rd.press_keycode(KEY_ESC)
    dom.wait_selector(automation, "[data-testid=viewer-extract-frame-menu]", "viewer orb menu closed", absent=True)
    assert not automation.eval("return document.querySelector('[data-testid=media-viewer] video').paused;"), (
        "canceling extract-frame menu must not pause playback"
    )

    before_v1 = canvas_entries_by_id(automation, project_id)
    rd.click_selector(automation, "[data-testid=viewer-extract-frame-button]")
    dom.wait_selector(automation, "[data-testid=viewer-extract-frame-menu]", "viewer orb extract menu reopened", visible=True)
    orb_time = dom.text_of(automation, "[data-testid=viewer-extract-frame-current-time]")
    assert orb_time.startswith(("00:02.", "00:03.", "00:04.", "00:05.", "00:06.")), orb_time
    rd.click_selector(automation, "[data-testid=viewer-extract-frame-current]")
    wait_for(
        automation,
        "const v=document.querySelector('[data-testid=media-viewer] video');"
        "const fb=document.querySelector('[data-testid=viewer-extract-frame-feedback]');"
        "return Boolean(v&&v.paused&&fb&&fb.getAttribute('role')==='status'&&fb.dataset.state==='extracted');",
        "viewer current frame paused and showed inline feedback",
    )
    paused_ms = round(float(automation.eval("return document.querySelector('[data-testid=media-viewer] video').currentTime;")) * 1000)
    assert dom.exists(automation, "[data-testid=media-viewer]"), "viewer must stay open after extraction"
    after_v1_cur = canvas_entries_by_id(automation, project_id)
    v1_cur_id = next(nid for nid in after_v1_cur if nid not in before_v1)
    v1_cur_info = _verify_extracted_png(
        db_path, media_root, v1_cur_id,
        expected_color="green", expected_mode="current", expected_source_asset_id=v1_asset_id,
        expected_ts_range=(2000, 6999),
    )
    assert 0 <= paused_ms - int(v1_cur_info["params"]["timestamp_ms"]) <= 150, (
        paused_ms, v1_cur_info["params"],
    )

    stage_rect = dom.rect_of(automation, "[data-testid=media-viewer-stage]")
    dom.context_menu(
        automation,
        "[data-testid=media-viewer-stage]",
        client_point=(stage_rect["left"] + stage_rect["width"] * 0.5, stage_rect["top"] + stage_rect["height"] * 0.45),
    )
    _hover_open_submenu(
        automation, rd, "[data-testid=viewer-stage-extract-frame]",
        "[data-testid=viewer-stage-extract-frame-menu]", "viewer stage extract frame submenu",
    )
    rd.click_selector(automation, "[data-testid=viewer-stage-extract-frame-last]")
    wait_for(
        automation,
        "const fb=document.querySelector('[data-testid=viewer-extract-frame-feedback]');"
        "return Boolean(fb&&fb.textContent.includes('尾帧'));",
        "viewer inline feedback updated to last frame",
    )
    assert dom.exists(automation, "[data-testid=media-viewer]"), "viewer must stay open after stage menu extraction"
    after_v1_last = canvas_entries_by_id(automation, project_id)
    v1_last_id = next(nid for nid in after_v1_last if nid not in after_v1_cur)
    _verify_extracted_png(
        db_path, media_root, v1_last_id,
        expected_color="blue", expected_mode="last", expected_source_asset_id=v1_asset_id,
    )
    mv_entry = after_v1_last[mv_video_id]
    for fid in (v1_cur_id, v1_last_id):
        f_entry = after_v1_last[fid]
        assert f_entry["x"] >= mv_entry["x"] + mv_entry["width"] - 0.5
        assert_no_overlap_with(f_entry, list(after_v1_last.values()), f"viewer extracted node {fid} overlap")

    # 关闭大查看器：验证「全部隐藏」模式批量补触发两条新边回显 + 可点击轻提示交接
    expected_edges = [f"{mv_video_id}->{v1_cur_id}", f"{mv_video_id}->{v1_last_id}"]
    _install_edge_reveal_probe(automation, edge_ids=expected_edges)
    dom.close_viewer(automation)
    dom.wait_selector(automation, "[data-testid=canvas-notice]", "viewer close notice handoff", visible=True)
    handoff_text = dom.text_of(automation, "[data-testid=canvas-notice]")
    assert "尾帧" in handoff_text, handoff_text
    assert automation.eval("return document.querySelector('[data-testid=canvas-notice]')?.tagName;") == "BUTTON"
    _wait_edge_reveal_probes(automation, expected_edges, "viewer close batch hidden edge reveal")
    wait_for(automation, "return document.querySelectorAll('.react-flow__edge').length===0;", "batch edges hidden after reveal")

    rd.click_selector(automation, "[data-testid=canvas-notice]")
    wait_for(
        automation,
        f"const sel=[...document.querySelectorAll('.react-flow__node.selected')].map(n=>n.dataset.id);"
        f"return sel.length===1&&sel[0]==={json.dumps(v1_last_id)};",
        "clicking handed-off viewer notice selects last frame node",
    )
    assert not dom.exists(automation, "[data-testid=node-configuration-dock]")

    mv_after = dom.get_node(automation, mv_video_id)
    assert mv_after["selected_version_id"] == v2_id and mv_after["current_asset_id"] == v2_asset_id
    assert mv_after["version_count"] == 2
    assert len(list_project_tasks(automation, project_id)) == tasks_before
    assert sha256_hex(lookup_asset_disk_path(db_path, media_root, v1_asset_id)) == v1_sha
    assert sha256_hex(lookup_asset_disk_path(db_path, media_root, v2_asset_id)) == v2_sha
    return mv_video_id, v1_cur_id, v1_last_id, v1_asset_id


def _run_extracted_frame_undo_flow(
    automation: Automation,
    ctx: SuiteContext,
    rd: RemoteDesktopSession,
    project_id: str,
    db_path: Path,
    mv_video_id: str,
    target_frame_id: str,
    expected_v1_asset_id: str,
) -> None:
    _select_visibility(automation, rd, VIS_ALL, "连线显示：全部显示")
    dom.click(automation, "[data-testid=zoom-fit]")
    dom.wait_viewport_stable(automation, "fit all nodes and edges")
    ctx.capture_scene(automation, "video-editing-01-canvas-frames.png")

    entries_before = canvas_entries_by_id(automation, project_id)
    target_before = entries_before[target_frame_id]
    refs_before = dom.get_node(automation, target_frame_id)["node_references"]
    slot_before = dom.get_config(automation, target_frame_id)["references"][0]["id"]
    assert len(refs_before) == 1 and refs_before[0]["source_node_id"] == mv_video_id, refs_before
    deriv_before = db.query_readonly(
        db_path,
        "SELECT input_asset_id, kind, role FROM asset_derivation_inputs WHERE output_asset_id=? AND slot_index=0",
        (target_before["node"]["current_asset_id"],),
    )
    assert deriv_before == [{"input_asset_id": expected_v1_asset_id, "kind": "video", "role": "source"}], deriv_before

    node_count = len(entries_before)
    ensure_focus(automation, rd)
    rd.press_keycode(KEY_Z, ctrl=True)
    wait_for(
        automation,
        f"return !document.querySelector('[data-id=\"{target_frame_id}\"]')"
        f"&&document.querySelectorAll('.react-flow__node').length==={node_count - 1}"
        f"&&!document.querySelector('.react-flow__edge[data-id=\"{mv_video_id}->{target_frame_id}\"]');",
        "undo removes extracted frame node and edge",
    )

    rd.press_keycode(KEY_Z, ctrl=True, shift=True)
    wait_for(
        automation,
        f"return Boolean(document.querySelector('[data-id=\"{target_frame_id}\"]'))"
        f"&&document.querySelectorAll('.react-flow__node').length==={node_count}"
        f"&&Boolean(document.querySelector('.react-flow__edge[data-id=\"{mv_video_id}->{target_frame_id}\"]'));",
        "redo restores extracted frame node and edge",
    )
    restored = canvas_entries_by_id(automation, project_id)[target_frame_id]
    assert restored["x"] == target_before["x"] and restored["y"] == target_before["y"]
    assert restored["node"]["name"] == target_before["node"]["name"]
    assert restored["node"]["current_asset_id"] == target_before["node"]["current_asset_id"]
    assert dom.get_node(automation, target_frame_id)["node_references"] == refs_before
    assert dom.get_config(automation, target_frame_id)["references"][0]["id"] == slot_before


def _run_workbench_tool_switch_and_unsaved_guard_flow(
    automation: Automation,
    rd: RemoteDesktopSession,
    project_id: str,
    video_id: str,
) -> None:
    """验收统一视频工作台跨工具切换（持久复用 <video>）及未保存切换/退出拦截（不额外跑末尾转码）"""
    tasks_before = {str(task["id"]) for task in list_project_tasks(automation, project_id)}
    dom.click_node_action_edit(automation, video_id, "trim-video", rd=rd)
    dom.wait_selector(automation, "[data-testid=video-editor-modal]", "workbench opened from node action bar", visible=True)
    wait_for(
        automation,
        "const v=document.querySelector('[data-testid=video-trim-video]');"
        "return Boolean(v&&v.readyState>=2&&Number.isFinite(v.duration)&&v.duration>0);",
        "workbench trim video ready",
        timeout=15.0,
    )
    assert automation.eval(
        "const v=document.querySelector('[data-testid=video-editor-modal] video');"
        "window.__workbenchVideoEl=v;return Boolean(v&&v.readyState>=2);"
    )

    rd.click_selector(automation, "[data-testid=video-editor-tool-speed]")
    wait_for(
        automation,
        "return document.querySelector('[data-testid=video-editor-tool-speed]')?.getAttribute('aria-selected')==='true';",
        "clean switch to speed tool",
    )
    assert not dom.exists(automation, "[data-testid=video-editor-unsaved-dialog]")
    assert automation.eval(
        "const v=document.querySelector('[data-testid=video-editor-modal] video');"
        "return Boolean(v&&v===window.__workbenchVideoEl&&v.readyState>=2);"
    )

    dom.wait_selector(automation, "[data-testid=video-speed-preset-150]", "speed 1.5x preset", visible=True)
    rd.click_selector(automation, "[data-testid=video-speed-preset-150]")
    wait_for(
        automation,
        "return document.querySelector('[data-testid=video-speed-preset-150]')?.getAttribute('aria-pressed')==='true';",
        "speed 1.5x preset active",
    )
    rd.click_selector(automation, "[data-testid=video-editor-tool-mux]")
    dom.wait_selector(automation, "[data-testid=video-editor-unsaved-dialog]", "dirty switch unsaved dialog", visible=True)
    rd.click_selector(automation, "[data-testid=video-editor-unsaved-keep]")
    dom.wait_selector(automation, "[data-testid=video-editor-unsaved-dialog]", "unsaved dialog dismissed (keep)", absent=True)
    assert automation.eval(
        "return document.querySelector('[data-testid=video-editor-tool-speed]')?.getAttribute('aria-selected')==='true'"
        "&&document.querySelector('[data-testid=video-speed-preset-150]')?.getAttribute('aria-pressed')==='true';"
    )

    rd.click_selector(automation, "[data-testid=video-editor-tool-mux]")
    dom.wait_selector(automation, "[data-testid=video-editor-unsaved-dialog]", "dirty switch unsaved dialog reopened", visible=True)
    rd.click_selector(automation, "[data-testid=video-editor-unsaved-discard]")
    wait_for(
        automation,
        "return document.querySelector('[data-testid=video-editor-tool-mux]')?.getAttribute('aria-selected')==='true';",
        "discard switches to mux tool",
    )

    for next_tool in ("text", "watermark", "trim"):
        rd.click_selector(automation, f"[data-testid=video-editor-tool-{next_tool}]")
        wait_for(
            automation,
            f"return document.querySelector('[data-testid=video-editor-tool-{next_tool}]')?.getAttribute('aria-selected')==='true';",
            f"clean switch to {next_tool} tool",
        )
        assert not dom.exists(automation, "[data-testid=video-editor-unsaved-dialog]")
        assert automation.eval(
            "const v=document.querySelector('[data-testid=video-editor-modal] video');"
            "return Boolean(v&&v===window.__workbenchVideoEl&&v.readyState>=2);"
        ), f"persistent video lost or reloaded on switch to {next_tool}"
    automation.eval("delete window.__workbenchVideoEl;return true;")

    dom.set_input(automation, "video-trim-start-input", "00:01.000")
    wait_for(
        automation,
        "return !document.querySelector('[data-testid=video-trim-confirm]')?.disabled;",
        "trim confirm enabled after start edit",
    )
    rd.press_keycode(KEY_ESC)
    dom.wait_selector(automation, "[data-testid=video-editor-unsaved-dialog]", "dirty exit unsaved dialog", visible=True)
    rd.click_selector(automation, "[data-testid=video-editor-unsaved-discard]")
    dom.wait_selector(automation, "[data-testid=video-editor-modal]", "workbench closed on discard", absent=True)
    assert {str(task["id"]) for task in list_project_tasks(automation, project_id)} == tasks_before


def _run_video_editing_flow(
    automation: Automation,
    env: dict[str, str],
    ctx: SuiteContext,
    temp_path: Path,
    db_path: Path,
) -> None:
    project_id = dom.create_project(automation, f"Video Extract E2E {time.strftime('%H%M%S')}")
    dom.wait_selector(automation, "[data-testid=toolbar-add]", "canvas toolbar ready")

    v1_path = temp_path / "scene-v1.mp4"
    v2_path = temp_path / "scene-v2.mp4"
    v1_bytes = make_segmented_mp4(v1_path, [("red", 2.0), ("green", 5.0), ("blue", 2.0)])
    make_segmented_mp4(v2_path, [("yellow", 2.0), ("cyan", 5.0), ("magenta", 2.0)])
    source_sha = sha256_hex(v1_bytes)
    media_root = temp_path / "config" / "Kurobako" / "media"

    video_id = dom.add_node_at(automation, "video", 180, 180)
    source_asset_id = dom.import_node_media(automation, video_id, v1_path)
    wait_for(
        automation,
        f"const v=document.querySelector('[data-id=\"{video_id}\"] video');"
        "return Boolean(v&&v.getAttribute('src')&&v.readyState>=1);",
        "canvas source video ready",
    )
    source_before = dom.get_node(automation, video_id)
    source_name = str(source_before["name"])
    assert source_name, source_before

    with RemoteDesktopSession(env) as rd:
        ensure_focus(automation, rd)
        _run_canvas_submenu_flow(
            automation, rd, project_id, db_path, media_root,
            video_id, source_asset_id, source_sha, source_name, source_before,
        )
        mv_video_id, _v1_cur_id, v1_last_id, v1_asset_id = _run_viewer_multiversion_flow(
            automation, rd, project_id, db_path, media_root, v1_path, v2_path,
        )
        _run_extracted_frame_undo_flow(
            automation, ctx, rd, project_id, db_path, mv_video_id, v1_last_id, v1_asset_id,
        )
        run_video_trim_viewer_and_canvas_flow(
            automation, ctx, rd, project_id, db_path, media_root, mv_video_id, v1_asset_id,
        )
        run_local_job_progress_cancel_quit_and_undo_flow(
            automation, ctx, rd, project_id, db_path, media_root, temp_path, video_id,
        )
        run_audio_fade_flow(
            automation, ctx, rd, project_id, db_path, media_root, temp_path,
        )
        run_video_speed_flow(
            automation, ctx, rd, project_id, db_path, media_root, temp_path,
        )
        run_video_mux_flow(
            automation, ctx, rd, project_id, db_path, media_root, temp_path,
        )
        run_video_overlay_text_flow(
            automation, ctx, rd, project_id, db_path, media_root, temp_path,
        )
        run_video_watermark_flow(
            automation, ctx, rd, project_id, db_path, media_root, temp_path,
        )
        _run_workbench_tool_switch_and_unsaved_guard_flow(
            automation, rd, project_id, video_id,
        )
        dom.flush_pending(automation)
        automation.menu("文件", "退出 Kurobako")


def _run_narrow_en_workbench_smoke(
    automation: Automation,
    env: dict[str, str],
    ctx: SuiteContext,
    temp_path: Path,
) -> None:
    """单一 en 860×560 窄视口烟测：复用同一组视频/音频节点顺序切换统一工作台 5 个工具 tab + AudioFadeModal"""
    dom.create_project(automation, "Video Workbench Narrow EN")
    dom.wait_selector(automation, "[data-testid=toolbar-add]", "narrow en canvas toolbar ready")

    video_path = temp_path / "narrow-en-video.mp4"
    audio_path = temp_path / "narrow-en-audio.wav"
    make_segmented_mp4(video_path, [("red", 2.0), ("blue", 2.0)], with_audio=True)
    write_wav(audio_path, frequency=440.0, duration_ms=4000, sample_rate=48000)

    video_id = dom.add_node_at(automation, "video", 180, 180)
    dom.import_node_media(automation, video_id, video_path)
    audio_id = dom.add_node_at(automation, "audio", 480, 180)
    dom.import_node_media(automation, audio_id, audio_path)
    wait_for(
        automation,
        f"const v=document.querySelector('[data-id=\"{video_id}\"] video');"
        "return Boolean(v&&v.getAttribute('src')&&v.readyState>=1);",
        "en narrow video ready",
    )
    wait_for(
        automation,
        f"const a=document.querySelector('[data-id=\"{audio_id}\"] audio');"
        "return Boolean(a&&a.getAttribute('src')&&a.readyState>=1);",
        "en narrow audio ready",
    )

    tab_checks = (
        ("trim", "[data-testid=video-trim-confirm]", "[data-testid=video-trim-cancel]"),
        ("speed", "[data-testid=video-speed-confirm]", "[data-testid=video-speed-cancel]"),
        ("mux", "[data-testid=video-mux-confirm]", "[data-testid=video-mux-cancel]"),
        ("text", "[data-testid=video-overlay-confirm]", "[data-testid=video-overlay-cancel]"),
        ("watermark", "[data-testid=video-watermark-confirm]", "[data-testid=video-watermark-cancel]"),
    )

    with RemoteDesktopSession(env) as rd:
        ensure_focus(automation, rd)
        dom.click_node_action_edit(automation, video_id, "trim-video", rd=rd)
        dom.wait_selector(automation, "[data-testid=video-editor-modal]", "en narrow workbench open", visible=True)

        for tool_id, confirm_sel, cancel_sel in tab_checks:
            tab_sel = f"[data-testid=video-editor-tool-{tool_id}]"
            if tool_id != "trim":
                rd.click_selector(automation, tab_sel)
            wait_for(
                automation,
                f"return document.querySelector({json.dumps(tab_sel)})?.getAttribute('aria-selected')==='true';",
                f"en narrow {tool_id} tab selected",
            )
            dom.wait_selector(automation, confirm_sel, f"en narrow {tool_id} confirm", visible=True)
            assert_no_cjk(automation, f"en 860x560 workbench {tool_id}")
            assert_layout_clean(automation, f"en 860x560 workbench {tool_id}")
            _assert_control_hit_testable(automation, confirm_sel, f"en 860x560 {tool_id} confirm")
            _assert_control_hit_testable(automation, cancel_sel, f"en 860x560 {tool_id} cancel")
            if tool_id == "trim":
                ctx.capture_scene(automation, "video-editing-06-narrow-en-trim-modal.png")

        rd.press_keycode(KEY_ESC)
        dom.wait_selector(automation, "[data-testid=video-editor-modal]", "en narrow workbench closed", absent=True)

        dom.click_node_action_edit(automation, audio_id, "fade-audio", rd=rd)
        dom.wait_selector(automation, "[data-testid=audio-fade-modal]", "en narrow audio fade modal", visible=True)
        wait_for(
            automation,
            "const a=document.querySelector('[data-testid=audio-fade-audio]');"
            "return Boolean(a&&a.readyState>=1&&Number.isFinite(a.duration)&&a.duration>0);",
            "en narrow audio fade ready",
            timeout=15.0,
        )
        assert_no_cjk(automation, "en 860x560 audio fade modal")
        assert_layout_clean(automation, "en 860x560 audio fade modal")
        _assert_control_hit_testable(automation, "[data-testid=audio-fade-confirm]", "en 860x560 audio fade confirm")
        _assert_control_hit_testable(automation, "[data-testid=audio-fade-cancel]", "en 860x560 audio fade cancel")
        ctx.capture_scene(automation, "video-editing-10-narrow-en-audio-fade-modal.png")
        rd.press_keycode(KEY_ESC)
        dom.wait_selector(automation, "[data-testid=audio-fade-modal]", "en narrow audio fade closed", absent=True)

        dom.flush_pending(automation)
        automation.menu("File", "Quit Kurobako")


def run(ctx: SuiteContext) -> None:
    """运行域 11 桌面无头验收（视频抽帧、截取、音频淡入淡出、倒放、合入音轨、长句字幕换行、SAR 水印与单实例 en 860×560 窄视口烟测）"""
    with ctx.make_temp_dir(prefix="kb-video-edit-") as temp:
        desktop_temp = Path(temp)
        desktop_env = os.environ.copy()
        with isolated_desktop(desktop_temp, desktop_env, content_size="1280x860"):
            desktop = (desktop_temp, desktop_env)
            run_in_desktop(
                ctx,
                "kb-video-edit-",
                "video-editing.log",
                lambda automation, scenario_dir, env, pid: _run_video_editing_flow(
                    automation, env, ctx, scenario_dir, db.database_path_for_pid(pid)
                ),
                content_size="1280x860",
                desktop=desktop,
            )
            run_in_desktop(
                ctx,
                "kb-vid-en-860-",
                "video-editing-narrow-en.log",
                lambda automation, scenario_dir, env, pid: _run_narrow_en_workbench_smoke(
                    automation, env, ctx, scenario_dir
                ),
                content_size="860x560",
                desktop=desktop,
                extra_env={"MYGO_LOCALE": "en"},
            )
