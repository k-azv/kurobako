"""领域套件 11：视频抽帧、截取视频片段、音频淡入淡出、视频变速/倒放/往返循环、视频合入新音轨、标题与字幕及三语言窄视口端到端验收"""

from __future__ import annotations

import json
import os
from pathlib import Path
import re
import time
from typing import Any

from e2e import db, dom, providers
from e2e.audio_fade_flow import run_audio_fade_flow, run_narrow_locale_audio_fade_flow
from e2e.fake_provider import FakeProviderServer
from e2e.harness import (
    Automation,
    SuiteContext,
    isolated_desktop,
    launch_and_run,
    make_app_env,
    wait_for,
)
from e2e.media_fixtures import decode_png_rgba, sha256_hex
from e2e.remote_desktop import KEY_ESC, KEY_Z, RemoteDesktopSession
from e2e.video_speed_flow import run_narrow_locale_video_speed_flow, run_video_speed_flow
from e2e.media_editor_helpers import (
    PALETTE,
    assert_no_overlap_with,
    canvas_entries_by_id,
    ensure_focus,
    list_project_tasks,
    lookup_asset_disk_path,
    lookup_node_asset_disk_info,
    make_segmented_mp4,
    rects_overlap,
    wait_local_job,
)
from e2e.video_mux_flow import run_narrow_locale_mux_flow, run_video_mux_flow
from e2e.video_overlay_text_flow import (
    run_narrow_locale_overlay_text_flow,
    run_video_overlay_text_flow,
)
from e2e.video_watermark_flow import run_narrow_locale_watermark_flow, run_video_watermark_flow
from e2e.video_trim_flow import (
    run_local_job_progress_cancel_quit_and_undo_flow,
    run_narrow_locale_trim_flow,
    run_video_trim_viewer_and_canvas_flow,
)
from e2e.version_branch_flow import node_versions, open_config

VIS_TRIGGER = "[data-testid=canvas-connection-visibility-trigger]"
VIS_MENU = "[data-testid=canvas-connection-visibility-menu]"
VIS_ALL = "[data-testid=canvas-connection-visibility-all]"
VIS_HIDDEN = "[data-testid=canvas-connection-visibility-hidden]"

ARCHIVE_TS_RE = re.compile(r"-frame-\d{2}m\d{2}s\d{3}ms\.png$")
PARAM_TS_RE = re.compile(r"^\d{2}:\d{2}\.\d{3}$")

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


def _submenu_is_open(automation: Automation, menu_sel: str) -> bool:
    return bool(
        automation.eval(
            f"const el=document.querySelector({json.dumps(menu_sel)});"
            "return Boolean(el&&!el.hasAttribute('data-closed')&&!el.hasAttribute('data-ending-style')"
            "&&el.getBoundingClientRect().width>0);"
        )
    )


def _move_diagonal_to_submenu_item(
    automation: Automation,
    rd: RemoteDesktopSession,
    trigger_sel: str,
    menu_sel: str,
    item_sel: str,
    label: str,
    *,
    steps: int = 8,
    step_delay_s: float = 0.055,
    settle_after_s: float = 0.36,
) -> None:
    """从父触发项中心沿直线斜向慢速滑入子菜单目标项（跨过兄弟项与缝隙），复现并守卫 Round 1 闪关缺陷"""
    _hover_open_submenu(automation, rd, trigger_sel, menu_sel, label)
    start_rect = dom.rect_of(automation, trigger_sel)
    end_rect = dom.rect_of(automation, item_sel)
    sx = start_rect["left"] + start_rect["width"] * 0.5
    sy = start_rect["top"] + start_rect["height"] * 0.5
    ex = end_rect["left"] + end_rect["width"] * 0.5
    ey = end_rect["top"] + end_rect["height"] * 0.5
    for step in range(1, steps + 1):
        frac = step / steps
        rd.move_pointer(automation, sx + (ex - sx) * frac, sy + (ey - sy) * frac)
        time.sleep(step_delay_s)
        assert _submenu_is_open(automation, menu_sel), f"{label} closed mid-diagonal at step {step}/{steps}"
    # 停留在子菜单目标项超过 closeDelay (260ms)，确保 Base UI 残留 sibling-open 定时器不会误关
    time.sleep(settle_after_s)
    assert _submenu_is_open(automation, menu_sel), f"{label} closed after landing on target item"


def _click_slider_at(automation: Automation, selector: str, fraction: float) -> None:
    automation.eval(
        f"const el=document.querySelector({json.dumps(selector)});if(!el)throw new Error('missing '+{json.dumps(selector)});"
        f"const r=el.getBoundingClientRect(),x=r.left+r.width*{fraction},y=r.top+r.height/2;"
        "const b={bubbles:true,cancelable:true,view:window,button:0,pointerId:1,pointerType:'mouse',isPrimary:true};"
        "el.dispatchEvent(new PointerEvent('pointerdown',{...b,buttons:1,clientX:x,clientY:y}));"
        "await new Promise(res=>requestAnimationFrame(res));"
        "el.dispatchEvent(new PointerEvent('pointerup',{...b,buttons:0,clientX:x,clientY:y}));return true;"
    )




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
    # 未播放时先验证右键菜单不再包含抽帧项，再通过 Node Action Bar「提取帧」下拉确认「提取当前帧」启用且读数为 00:00.0
    dom.context_menu(automation, f'[data-id="{video_id}"] .node-main-card')
    dom.wait_selector(automation, "[data-testid=node-context-menu]", "slimmed video context menu", visible=True)
    assert not dom.exists(automation, "[data-testid=node-context-extract-frame]")
    rd.press_keycode(KEY_ESC)
    dom.wait_selector(automation, "[data-testid=node-context-menu]", "context menu dismissed", absent=True)

    dom.open_node_action_extract_frame_menu(automation, video_id, rd=rd)
    assert dom.text_of(automation, "[data-testid=node-action-bar-extract-frame-current-time]") == "00:00.0"
    rd.press_keycode(KEY_ESC)
    dom.wait_selector(automation, "[data-testid=node-action-bar-extract-frame-menu]", "extract menu dismissed", absent=True)

    # 切至「全部隐藏」模式，验证画布右键抽帧即时触发只读成线回显并淡出收回
    _select_visibility(automation, rd, VIS_HIDDEN, "连线显示：全部隐藏")

    # 内联播放视频、拖动进度条进入中段绿色区间（2.0s–4.0s）后暂停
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

    # 抽取当前帧（中段绿色）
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
    assert cur_entry["node"]["name"] == f"{source_name} 抽帧", cur_entry["node"]["name"]
    assert cur_entry["node"]["type"] == "image" and cur_entry["node"]["type_locked"] is True
    assert cur_entry["node"]["media"]["has_derivation"] is True and cur_entry["node"]["media"]["has_metadata"] is False
    assert cur_entry["x"] >= source_entry["x"] + source_entry["width"] - 0.5
    assert_no_overlap_with(cur_entry, list(after_cur.values()), "canvas current frame overlap")
    assert not dom.exists(automation, "[data-testid=node-configuration-dock]")
    assert dom.mygo_call(automation, "Generation.GetProjectTasksSnapshot", project_id, 50)["list_tasks"] == []

    # 校验即时只读成线回显并淡出收回
    _wait_edge_reveal_probes(automation, [f"{video_id}->{cur_id}"], "canvas hidden current-frame edge reveal")
    wait_for(automation, "return document.querySelectorAll('.react-flow__edge').length===0;", "edge hidden after reveal")

    # 校验可点击轻提示居中定位
    notice_text = dom.text_of(automation, "[data-testid=canvas-notice]")
    assert notice_text == f"已创建抽帧节点「{source_name} 抽帧」", notice_text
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

    # 经同一视频节点 Node Action Bar「提取帧」下拉点击「提取首帧」（红色），校验右侧无重叠错开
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
    assert first_entry["node"]["name"] == f"{source_name} 首帧", first_entry["node"]["name"]
    assert first_entry["x"] >= source_entry["x"] + source_entry["width"] - 0.5
    assert_no_overlap_with(first_entry, list(after_first.values()), "canvas first frame overlap")
    _verify_extracted_png(
        db_path, media_root, first_id,
        expected_color="red", expected_mode="first", expected_source_asset_id=source_asset_id,
    )

    # 校验源视频节点与磁盘源文件 SHA-256 零变动、零新增任务
    assert dom.mygo_call(automation, "Generation.GetProjectTasksSnapshot", project_id, 50)["list_tasks"] == []
    source_after = dom.get_node(automation, video_id)
    for key in ("current_asset_id", "selected_version_id", "version_count", "node_references"):
        assert source_after[key] == source_before[key], (key, source_before[key], source_after[key])
    assert sha256_hex(lookup_asset_disk_path(db_path, media_root, source_asset_id)) == source_sha
    return cur_id, first_id


def _generate_video_version(
    automation: Automation,
    project_id: str,
    node_id: str,
    expected_count: int,
    label: str,
    fake: FakeProviderServer,
) -> list[dict[str, Any]]:
    btn_state = automation.eval(
        "const b=document.querySelector('[aria-label=生成]');"
        "return b?{disabled:b.disabled,ariaDisabled:b.getAttribute('aria-disabled'),title:b.getAttribute('title')}:null;"
    )
    if not btn_state or btn_state["disabled"]:
        cfg = dom.get_config(automation, node_id)
        raise AssertionError(f"{label}: generate button unavailable: {btn_state}, config={cfg}")
    dom.click(automation, "[aria-label=生成]")

    deadline = time.monotonic() + 30.0
    while time.monotonic() < deadline:
        node = dom.get_node(automation, node_id)
        versions = node_versions(automation, node_id)
        if (
            node["version_count"] == expected_count
            and len(versions) == expected_count
            and node["current_asset_id"]
            and node["selected_version_id"] == versions[-1]["id"]
        ):
            dom.wait_node_lock(automation, node_id, locked=False)
            return versions
        tasks = [t for t in dom.mygo_call(automation, "Generation.GetProjectTasksSnapshot", project_id, 50)["list_tasks"] if t["node_id"] == node_id]
        if tasks and tasks[-1]["status"] in ("failed", "cancelled", "abandoned", "uncertain"):
            raise AssertionError(f"{label}: task ended abnormally: {tasks[-1]}, v2_requests={len(fake.v2_requests)}")
        time.sleep(0.15)
    tasks = dom.mygo_call(automation, "Generation.GetProjectTasksSnapshot", project_id, 50)["list_tasks"]
    raise AssertionError(
        f"{label}: timed out; node={dom.get_node(automation, node_id)}, versions={node_versions(automation, node_id)}, "
        f"tasks={tasks}, v2_requests={len(fake.v2_requests)}, http_tail={fake.requests[-6:]}"
    )


def _run_viewer_multiversion_flow(
    automation: Automation,
    ctx: SuiteContext,
    rd: RemoteDesktopSession,
    fake: FakeProviderServer,
    project_id: str,
    db_path: Path,
    media_root: Path,
    v1_bytes: bytes,
    v2_bytes: bytes,
) -> tuple[str, str, str, str]:
    provider = providers.create_minimax_provider(
        automation, "MiniMax 视频验收", base_url=fake.base_url, api_key="video-e2e-key", models=("MiniMax-H3-Max",),
    )
    mv_video_id = dom.add_node_at(automation, "video", 180, 560)
    open_config(automation, mv_video_id)
    dom.choose_model(automation, provider["id"], "MiniMax-H3-Max")
    dom.click_text(automation, ".configuration-mode-tabs button", "文生视频")
    dom.wait_config(automation, mv_video_id, lambda d: d.get("input_mode") == "text-to-video", "mv video text-to-video mode")
    dom.wait_config_idle(automation)

    # 生成 V1（红/绿/蓝）与 V2（黄/青/品红），V2 成为当前选用版本，V1 作为历史版本快览目标
    with fake.lock:
        fake._mp4_bytes = v1_bytes
    dom.set_prompt(automation, "video v1 segmented")
    dom.wait_config(automation, mv_video_id, lambda d: dom.config_prompt_text(d) == "video v1 segmented", "video v1 prompt saved")
    dom.flush_pending(automation)
    dom.wait_config_idle(automation)
    v1_versions = _generate_video_version(automation, project_id, mv_video_id, 1, "video V1 generated", fake)
    v1_id = str(v1_versions[0]["id"])
    v1_asset_id = str(v1_versions[0]["output_asset_id"])

    with fake.lock:
        fake._mp4_bytes = v2_bytes
    dom.set_prompt(automation, "video v2 segmented")
    dom.wait_config(automation, mv_video_id, lambda d: dom.config_prompt_text(d) == "video v2 segmented", "video v2 prompt saved")
    dom.flush_pending(automation)
    dom.wait_config_idle(automation)
    v2_versions = _generate_video_version(automation, project_id, mv_video_id, 2, "video V2 generated", fake)
    v2_id = str(v2_versions[1]["id"])
    v2_asset_id = str(v2_versions[1]["output_asset_id"])
    dom.close_config(automation)

    v1_sha = sha256_hex(lookup_asset_disk_path(db_path, media_root, v1_asset_id))
    v2_sha = sha256_hex(lookup_asset_disk_path(db_path, media_root, v2_asset_id))
    tasks_before = len(dom.mygo_call(automation, "Generation.GetProjectTasksSnapshot", project_id, 50)["list_tasks"])
    mv_before = dom.get_node(automation, mv_video_id)
    assert mv_before["selected_version_id"] == v2_id and mv_before["current_asset_id"] == v2_asset_id

    # 确保处于「全部隐藏」模式以便验证关闭查看器后的批量补触发回显
    dom.click(automation, "[data-testid=zoom-fit]")
    dom.wait_viewport_stable(automation, "fit before multi-version viewer")
    _select_visibility(automation, rd, VIS_HIDDEN, "连线显示：全部隐藏")

    # 展开版本条并经右键「预览此版本」在共用大查看器内打开历史版本 V1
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

    # 播放 V1 并定位至中段绿色区间（2.0s–4.0s），验证打开圆钮菜单与按 Escape 均不打断播放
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

    # 再次打开圆钮菜单并点击「提取当前帧」：自动暂停锁时并保持查看器打开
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

    # 同一查看器会话内经舞台右键「提取帧」子菜单连续抽取历史 V1 尾帧（蓝色）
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

    # 点击交接的轻提示居中并单选尾帧节点（不弹开生成面板）
    rd.click_selector(automation, "[data-testid=canvas-notice]")
    wait_for(
        automation,
        f"const sel=[...document.querySelectorAll('.react-flow__node.selected')].map(n=>n.dataset.id);"
        f"return sel.length===1&&sel[0]==={json.dumps(v1_last_id)};",
        "clicking handed-off viewer notice selects last frame node",
    )
    assert not dom.exists(automation, "[data-testid=node-configuration-dock]")

    # 校验原视频节点选中版本未变、V1/V2 磁盘 SHA-256 零变动、顶栏任务数零新增
    mv_after = dom.get_node(automation, mv_video_id)
    assert mv_after["selected_version_id"] == v2_id and mv_after["current_asset_id"] == v2_asset_id
    assert mv_after["version_count"] == 2
    assert len(dom.mygo_call(automation, "Generation.GetProjectTasksSnapshot", project_id, 50)["list_tasks"]) == tasks_before
    assert sha256_hex(lookup_asset_disk_path(db_path, media_root, v1_asset_id)) == v1_sha
    assert sha256_hex(lookup_asset_disk_path(db_path, media_root, v2_asset_id)) == v2_sha
    return mv_video_id, v1_cur_id, v1_last_id, v1_asset_id


def _run_source_info_and_undo_flow(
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

    # 抽帧图片节点右键无「保存提示词」，经「来源信息」验证视频抽帧参数表与「原视频」来源
    dom.context_menu(automation, f'[data-id="{target_frame_id}"] .node-main-card')
    dom.wait_selector(automation, "[data-testid=node-context-menu]", "extracted frame context menu", visible=True)
    assert not dom.exists(automation, "[data-testid=node-context-save-prompt]")
    assert dom.text_of(automation, "[data-testid=node-context-metadata]") == "来源信息"
    dom.click(automation, "[data-testid=node-context-metadata]")
    dom.wait_selector(automation, "[data-testid=viewer-metadata-panel]", "frame source info drawer", visible=True)
    dom.wait_selector(automation, "[data-testid=viewer-derivation-operation]", "frame derivation op", visible=True)
    time.sleep(0.25)

    drawer = automation.eval(
        "const panel=document.querySelector('[data-testid=viewer-metadata-panel]');"
        "const title=panel.querySelector('header span');"
        "const tr=title.getBoundingClientRect();"
        "const tools=document.querySelector('[data-testid=viewer-stage-tools]').getBoundingClientRect();"
        "const chrome=document.querySelector('.viewer-stage-chrome').getBoundingClientRect();"
        "const paramRows=[...panel.querySelectorAll('table tbody tr')].map(r=>({testid:r.dataset.testid,text:r.textContent.trim()}));"
        "const srcRow=panel.querySelector('[data-testid=metadata-input-0]');"
        "return {aria:panel.getAttribute('aria-label'),"
        "op:document.querySelector('[data-testid=viewer-derivation-operation] strong')?.textContent?.trim()??'',"
        "caption:panel.querySelector('table caption')?.textContent?.trim()??'',"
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
    assert drawer["aria"] == "来源信息", drawer
    assert drawer["op"] == "视频抽帧", drawer
    assert drawer["caption"] == "抽帧参数", drawer
    by_id = {row["testid"]: row["text"] for row in drawer["paramRows"]}
    assert list(by_id.keys()) == [
        "viewer-parameter-frame_mode",
        "viewer-parameter-timestamp_ms",
        "viewer-parameter-output_size",
        "viewer-parameter-source_video_size",
        "viewer-parameter-source_duration",
    ], drawer
    assert "尾帧" in by_id["viewer-parameter-frame_mode"], by_id
    ts_val = dom.text_of(automation, "[data-testid=viewer-parameter-timestamp_ms] td")
    assert PARAM_TS_RE.match(ts_val), ts_val
    assert "320×180" in by_id["viewer-parameter-output_size"], by_id
    assert "320×180" in by_id["viewer-parameter-source_video_size"], by_id
    assert "0:09" in by_id["viewer-parameter-source_duration"], by_id
    assert "原视频" in drawer["srcText"] and "原图" not in drawer["srcText"], drawer
    assert not drawer["hasApply"] and not drawer["hasModel"] and not drawer["hasCopyPrompt"], drawer
    assert drawer["titleScrollWidth"] <= drawer["titleClientWidth"] + 1, drawer
    assert not rects_overlap(drawer["toolsRect"], drawer["titleRect"]), drawer
    assert not rects_overlap(drawer["chromeRect"], drawer["titleRect"]), drawer
    assert not rects_overlap(drawer["toolsRect"], drawer["chromeRect"]), drawer
    ctx.capture_scene(automation, "video-editing-02-source-info.png")
    dom.close_viewer(automation)

    # 验证单步真实 Ctrl+Z / Ctrl+Shift+Z 双向撤销/重做精确移除与复活抽帧节点、普通引用连线与 SlotID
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
    """验收从真实菜单进入统一视频工作台后跨工具切换、未保存切换拦截与退出 3 键确认闭环"""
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

    # 未改动时自由切换工具，不应弹出未保存确认弹窗且持久复用同一 <video>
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

    # 变速工具脏状态切换至音频合入：验证 3 键弹窗 -> 继续编辑保留状态 -> 放弃修改并切换成功
    dom.wait_selector(automation, "[data-testid=video-speed-preset-150]", "speed 1.5x preset", visible=True)
    rd.click_selector(automation, "[data-testid=video-speed-preset-150]")
    wait_for(
        automation,
        "return document.querySelector('[data-testid=video-speed-preset-150]')?.getAttribute('aria-pressed')==='true';",
        "speed 1.5x preset active",
    )
    rd.click_selector(automation, "[data-testid=video-editor-tool-mux]")
    dom.wait_selector(automation, "[data-testid=video-editor-unsaved-dialog]", "dirty switch unsaved dialog", visible=True)
    for btn in ("discard", "keep", "commit"):
        dom.wait_selector(automation, f"[data-testid=video-editor-unsaved-{btn}]", f"unsaved button {btn}", visible=True)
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

    # 无修改遍历其余工具 tab 并切回修剪（验证持久复用同一 <video> 且无重载退化）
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

    # 修剪脏状态退出 3 键确认：继续编辑保留输入 -> 放弃修改关闭零入队 -> 重开直接提交成功
    dom.set_input(automation, "video-trim-start-input", "00:01.000")
    wait_for(
        automation,
        "return !document.querySelector('[data-testid=video-trim-confirm]')?.disabled;",
        "trim confirm enabled after start edit",
    )
    rd.press_keycode(KEY_ESC)
    dom.wait_selector(automation, "[data-testid=video-editor-unsaved-dialog]", "dirty exit unsaved dialog", visible=True)
    rd.click_selector(automation, "[data-testid=video-editor-unsaved-keep]")
    dom.wait_selector(automation, "[data-testid=video-editor-unsaved-dialog]", "exit dialog closed (keep)", absent=True)
    assert automation.eval("return document.querySelector('[data-testid=video-trim-start-input]')?.value;") == "00:01.000"

    rd.press_keycode(KEY_ESC)
    dom.wait_selector(automation, "[data-testid=video-editor-unsaved-dialog]", "dirty exit unsaved dialog reopened", visible=True)
    rd.click_selector(automation, "[data-testid=video-editor-unsaved-discard]")
    dom.wait_selector(automation, "[data-testid=video-editor-modal]", "workbench closed on discard", absent=True)
    assert {str(task["id"]) for task in list_project_tasks(automation, project_id)} == tasks_before

    dom.click_node_action_edit(automation, video_id, "trim-video", rd=rd)
    dom.wait_selector(automation, "[data-testid=video-editor-modal]", "workbench reopened for commit button check", visible=True)
    wait_for(
        automation,
        "const v=document.querySelector('[data-testid=video-trim-video]');"
        "return Boolean(v&&v.readyState>=1&&Number.isFinite(v.duration)&&v.duration>0);",
        "reopened trim video ready",
        timeout=15.0,
    )
    dom.set_input(automation, "video-trim-start-input", "00:01.000")
    wait_for(
        automation,
        "return !document.querySelector('[data-testid=video-trim-confirm]')?.disabled;",
        "reopened trim confirm enabled",
    )
    rd.press_keycode(KEY_ESC)
    dom.wait_selector(automation, "[data-testid=video-editor-unsaved-dialog]", "dirty exit dialog for commit", visible=True)
    rd.click_selector(automation, "[data-testid=video-editor-unsaved-commit]")
    dom.wait_selector(automation, "[data-testid=video-editor-modal]", "workbench closed via unsaved commit", absent=True)

    found_job = None
    deadline = time.monotonic() + 15.0
    while time.monotonic() < deadline and found_job is None:
        for task in list_project_tasks(automation, project_id):
            if str(task["id"]) not in tasks_before and task.get("operation") == "video_trim":
                found_job = task
                break
        if found_job is None:
            time.sleep(0.1)
    assert found_job is not None, "unsaved commit did not enqueue video_trim task"
    new_job = wait_local_job(
        automation,
        str(found_job["id"]),
        lambda task: task.get("status") == "succeeded",
        "unsaved commit trim job succeeded",
        timeout=30.0,
    )
    assert new_job.get("source_node_id") == video_id, new_job


def _run_video_editing_flow(
    automation: Automation,
    env: dict[str, str],
    ctx: SuiteContext,
    temp_path: Path,
    db_path: Path,
    fake: FakeProviderServer,
) -> None:
    project_id = dom.create_project(automation, f"Video Extract E2E {time.strftime('%H%M%S')}")
    dom.wait_selector(automation, "[data-testid=toolbar-add]", "canvas toolbar ready")

    v1_path = temp_path / "scene-v1.mp4"
    v2_path = temp_path / "scene-v2.mp4"
    v1_bytes = make_segmented_mp4(v1_path, [("red", 2.0), ("green", 5.0), ("blue", 2.0)])
    v2_bytes = make_segmented_mp4(v2_path, [("yellow", 2.0), ("cyan", 5.0), ("magenta", 2.0)])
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
            automation, ctx, rd, fake, project_id, db_path, media_root, v1_bytes, v2_bytes,
        )
        _run_source_info_and_undo_flow(
            automation, ctx, rd, project_id, db_path, mv_video_id, v1_last_id, v1_asset_id,
        )
        run_video_trim_viewer_and_canvas_flow(
            automation, ctx, rd, project_id, db_path, media_root, mv_video_id, v1_asset_id,
        )
        stress_video_id = run_local_job_progress_cancel_quit_and_undo_flow(
            automation, ctx, rd, project_id, db_path, media_root, temp_path, video_id,
        )
        run_audio_fade_flow(
            automation, ctx, rd, project_id, db_path, media_root, temp_path, env, video_id,
        )
        run_video_speed_flow(
            automation, ctx, rd, project_id, db_path, media_root, temp_path,
            mv_video_id, v1_asset_id, video_id,
        )
        run_video_mux_flow(
            automation, ctx, rd, project_id, db_path, media_root, temp_path,
            mv_video_id, stress_video_id,
        )
        run_video_overlay_text_flow(
            automation, ctx, rd, project_id, db_path, media_root, temp_path,
            mv_video_id, stress_video_id, video_id,
        )
        run_video_watermark_flow(
            automation, ctx, rd, project_id, db_path, media_root, temp_path,
            mv_video_id, stress_video_id, video_id,
        )
        _run_workbench_tool_switch_and_unsaved_guard_flow(
            automation, rd, project_id, video_id,
        )
        dom.flush_pending(automation)
        automation.menu("文件", "退出 Kurobako")




def _run_narrow_locale_flows(
    automation: Automation,
    env: dict[str, str],
    ctx: SuiteContext,
    temp_path: Path,
    db_path: Path,
    *,
    locale_tag: str,
) -> None:
    run_narrow_locale_trim_flow(
        automation, env, ctx, temp_path, db_path, locale_tag=locale_tag, quit_after=False,
    )
    run_narrow_locale_mux_flow(
        automation, env, ctx, temp_path, locale_tag=locale_tag,
    )
    run_narrow_locale_overlay_text_flow(
        automation, env, ctx, temp_path, locale_tag=locale_tag,
    )
    run_narrow_locale_watermark_flow(
        automation, env, ctx, temp_path, locale_tag=locale_tag,
    )
    run_narrow_locale_audio_fade_flow(
        automation, env, ctx, temp_path, db_path, locale_tag=locale_tag, quit_after=False,
    )
    run_narrow_locale_video_speed_flow(
        automation, env, ctx, temp_path, db_path, locale_tag=locale_tag, quit_after=True,
    )


def run(ctx: SuiteContext) -> None:
    """运行域 11 桌面无头验收（视频抽帧、截取视频片段、音频淡入淡出、视频变速/倒放/往返循环、视频合入新音轨、标题与字幕、图片水印、取消零残留、重做栈保护、退出拦截及三语言窄视口布局）"""
    with FakeProviderServer() as fake:
        with ctx.make_temp_dir(prefix="kb-video-edit-") as temp:
            temp_path = Path(temp)
            socket_path = temp_path / "automation.sock"
            env = make_app_env(
                os.environ.copy(),
                temp_path / "config",
                temp_path / "data",
                socket_path,
                extra=ctx.extra_env,
            )
            with isolated_desktop(temp_path, env, content_size="1280x860"):
                launch_and_run(
                    ctx.app,
                    env,
                    socket_path,
                    temp_path / "video-editing.log",
                    lambda automation, _w, pid: _run_video_editing_flow(
                        automation, env, ctx, temp_path, db.database_path_for_pid(pid), fake
                    ),
                )

    for locale_tag, prefix in (("en", "kb-vid-en-860-"), ("zh-Hans", "kb-vid-zh-860-")):
        with ctx.make_temp_dir(prefix=prefix) as temp:
            temp_path = Path(temp)
            socket_path = temp_path / "automation.sock"
            env = make_app_env(
                os.environ.copy(),
                temp_path / "config",
                temp_path / "data",
                socket_path,
                extra={**ctx.extra_env, "MYGO_LOCALE": locale_tag},
            )
            with isolated_desktop(temp_path, env, content_size="860x560"):
                launch_and_run(
                    ctx.app,
                    env,
                    socket_path,
                    temp_path / f"video-editing-narrow-{locale_tag}.log",
                    lambda automation, _w, pid, tag=locale_tag: _run_narrow_locale_flows(
                        automation, env, ctx, temp_path, db.database_path_for_pid(pid), locale_tag=tag
                    ),
                )

    with ctx.make_temp_dir(prefix="kb-vid-xa-860-") as temp:
        temp_path = Path(temp)
        socket_path = temp_path / "automation.sock"
        env = make_app_env(
            os.environ.copy(),
            temp_path / "config",
            temp_path / "data",
            socket_path,
            extra={**ctx.extra_env, "MYGO_LOCALE": "en-XA"},
        )
        with isolated_desktop(temp_path, env, content_size="860x560"):
            launch_and_run(
                ctx.app,
                env,
                socket_path,
                temp_path / "video-editing-narrow-en-XA.log",
                lambda automation, _w, pid: run_narrow_locale_video_speed_flow(
                    automation, env, ctx, temp_path, db.database_path_for_pid(pid), locale_tag="en-XA",
                ),
            )
