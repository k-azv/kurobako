"""截取视频片段与本地 FFmpeg 后台转码队列 E2E 闭环（由 video_editing 套件调用）"""

from __future__ import annotations

import json
from pathlib import Path
import re
from typing import Any

from e2e import dom
from e2e.harness import Automation, SuiteContext, wait_for, wait_until
from e2e.i18n_checks import assert_layout_clean
from e2e.media_editor_helpers import (
    RUNNING_PROGRESS_ZH_RE,
    assert_no_overlap_with,
    assert_task_list_popover_layout,
    blobs_count,
    canvas_entries_by_id,
    close_task_list,
    ensure_focus,
    list_cloud_tasks,
    list_project_tasks,
    lookup_asset_disk_path,
    lookup_node_asset_disk_info,
    make_transcode_stress_mp4,
    open_task_list,
    wait_local_job,
)
from e2e.media_fixtures import sha256_hex
from e2e.remote_desktop import KEY_ESC, KEY_LEFT, KEY_RIGHT, KEY_Z, RemoteDesktopSession
from e2e.version_branch_flow import node_versions

TRIM_ARCHIVE_RE = re.compile(r"-trim-\d{2}m\d{2}s\d{3}ms-\d{2}m\d{2}s\d{3}ms\.mp4$")
QUIT_TITLE_ZH = "确认退出 Kurobako"
QUIT_BUTTONS_ZH = ["取消", "确认退出"]
QUIT_MESSAGE_ZH_1 = (
    "当前仍有 1 个进行中的任务，退出后将中断本地未发出的排队任务以及排队或运行中的本地媒体处理任务，"
    "已发往远端的任务会在下次启动时继续接回"
)


def _capture_quit_payload(automation: Automation, menu_file: str, menu_quit: str) -> dict[str, Any]:
    automation.eval(
        "window.__kurobakoQuitPayloads = window.__kurobakoQuitPayloads || [];"
        "window.__kurobakoE2EConfirmQuit = (payload) => {"
        "window.__kurobakoQuitPayloads.push(payload); return false; }; return true;"
    )
    automation.menu(menu_file, menu_quit)
    return wait_until(
        lambda: automation.eval(
            "return window.__kurobakoQuitPayloads.length ? window.__kurobakoQuitPayloads.shift() : null;"
        ),
        "quit confirmation hook payload",
        timeout=5.0,
    )


def _wait_modal_video_ready(automation: Automation, label: str) -> None:
    dom.wait_selector(automation, "[data-testid=video-editor-modal]", f"{label} modal open", visible=True)
    wait_for(
        automation,
        "const v=document.querySelector('[data-testid=video-trim-video]');"
        "return Boolean(v&&v.readyState>=1&&Number.isFinite(v.duration)&&v.duration>0);",
        f"{label} video metadata ready",
        timeout=15.0,
    )
    wait_for(
        automation,
        "const btn=document.querySelector('[data-testid=video-trim-confirm]');"
        "return Boolean(btn&&btn.disabled);",
        f"{label} initial full-range disabled state",
    )


def _verify_trim_derivation_db(
    db_path: Path,
    media_root: Path,
    clip_node_id: str,
    *,
    expected_source_asset_id: str,
    expected_start_ms: int,
    expected_end_ms: int,
    expected_has_audio: bool,
    expected_size: tuple[int, int] | None = None,
) -> dict[str, Any]:
    info = lookup_node_asset_disk_info(db_path, media_root, clip_node_id)
    assert info["mime_type"] == "video/mp4", info
    assert info["asset_kind"] == "video", info
    assert info["operation"] == "video_trim", info
    assert info["input_kind"] == "video" and info["input_role"] == "source", info
    assert info["input_asset_id"] == expected_source_asset_id, info
    assert TRIM_ARCHIVE_RE.search(str(info["asset_name"])), info["asset_name"]
    params = json.loads(info["params_json"])
    assert params["start_ms"] == expected_start_ms, params
    assert params["end_ms"] == expected_end_ms, params
    assert params["clip_duration_ms"] == expected_end_ms - expected_start_ms, params
    assert params["source_duration_ms"] >= expected_end_ms, params
    assert params["has_audio"] is expected_has_audio, params
    assert params["output_width"] % 2 == 0 and params["output_height"] % 2 == 0, params
    if expected_size is not None:
        assert (params["output_width"], params["output_height"]) == expected_size, params
    assert info["disk_path"].is_file() and info["disk_path"].stat().st_size > 0, info["disk_path"]
    info["params"] = params
    return info


def _verify_trim_source_info_drawer_lite(
    automation: Automation,
    ctx: SuiteContext,
    clip_node_id: str,
    *,
    expected_audio_label: str,
    expected_size_text: str,
) -> None:
    """单来源信息抽屉轻量代表性断言（双来源与源预览播放由 video_mux_flow 覆盖）"""
    dom.context_menu(automation, f'[data-id="{clip_node_id}"] .node-main-card')
    dom.wait_selector(automation, "[data-testid=node-context-menu]", "trimmed clip context menu", visible=True)
    assert not dom.exists(automation, "[data-testid=node-context-save-prompt]")
    assert dom.text_of(automation, "[data-testid=node-context-metadata]") == "来源信息"
    dom.click(automation, "[data-testid=node-context-metadata]")
    dom.wait_selector(automation, "[data-testid=viewer-metadata-panel]", "trim source info drawer", visible=True)
    dom.wait_selector(automation, "[data-testid=viewer-derivation-operation]", "trim derivation op", visible=True)
    dom.wait_settled(automation, "[data-testid=viewer-metadata-panel]", "trim source info drawer settled", include_ancestors=True)

    drawer = automation.eval(
        "const panel=document.querySelector('[data-testid=viewer-metadata-panel]');"
        "const rows=[...panel.querySelectorAll('table tbody tr')].map(r=>[r.dataset.testid,r.textContent.trim()]);"
        "return {aria:panel.getAttribute('aria-label'),"
        "op:document.querySelector('[data-testid=viewer-derivation-operation] strong')?.textContent?.trim()??'',"
        "rows,"
        "src0:panel.querySelector('[data-testid=metadata-input-0]')?.textContent?.trim()??'',"
        "hasApply:Boolean(document.querySelector('[data-testid=viewer-apply-config]'))};"
    )
    assert drawer["aria"] == "来源信息", drawer
    assert drawer["op"] == "截取视频片段", drawer
    by_id = dict(drawer["rows"])
    assert expected_size_text in by_id.get("viewer-parameter-output_size", ""), by_id
    assert expected_audio_label in by_id.get("viewer-parameter-audio_track", ""), by_id
    assert "原视频" in drawer["src0"], drawer
    assert not drawer["hasApply"], drawer
    assert_layout_clean(automation, "zh trim source info drawer")
    ctx.capture_scene(automation, "video-editing-04-trim-source-info.png")
    dom.click(automation, "[data-testid=media-viewer] [aria-label=关闭]")
    dom.wait_selector(automation, "[data-testid=media-viewer]", "trim source info viewer close", absent=True)


def run_video_trim_viewer_and_canvas_flow(
    automation: Automation,
    ctx: SuiteContext,
    rd: RemoteDesktopSession,
    project_id: str,
    db_path: Path,
    media_root: Path,
    mv_video_id: str,
    v1_asset_id: str,
) -> str:
    """验收查看器双入口（含历史 V1 预览、先关查看器不叠弹窗、Escape 还原）、手柄拖拽/方向键微调、来源信息抽屉与任务列表聚焦"""
    mv_before = dom.get_node(automation, mv_video_id)
    v1_sha = sha256_hex(lookup_asset_disk_path(db_path, media_root, v1_asset_id))
    v2_id = str(mv_before["selected_version_id"])
    v2_asset_id = str(mv_before["current_asset_id"])
    v1_id = str(node_versions(automation, mv_video_id)[0]["id"])
    tasks_before = len(list_cloud_tasks(automation, project_id))

    # 1. 打开多版本视频历史 V1 -> 点击大查看器右上圆钮「截取视频片段」 -> 验证查看器先关闭、不叠弹窗
    v1_thumb = f'[data-version-id="{v1_id}"] .version-thumbnail-select'
    if not dom.exists(automation, f"[data-testid=version-strip-{mv_video_id}]"):
        dom.click(automation, f"[data-testid=version-trigger-{mv_video_id}]")
        dom.wait_selector(automation, f"[data-testid=version-strip-{mv_video_id}]", "mv version strip for trim", visible=True)
    dom.wait_selector(automation, v1_thumb, "V1 thumbnail for trim", visible=True)
    dom.context_menu(automation, v1_thumb)
    dom.wait_selector(automation, "[data-testid=version-context-preview]", "version context preview", visible=True)
    dom.click(automation, "[data-testid=version-context-preview]")
    dom.click_viewer_edit(automation, "trim-video", rd=rd)
    dom.wait_selector(automation, "[data-testid=media-viewer]", "viewer closed before trim modal", absent=True)
    _wait_modal_video_ready(automation, "viewer orb trim modal")
    assert_layout_clean(automation, "zh 1280x860 trim modal (from orb)")

    # 验证 Escape 取消模态自动还原历史 V1 查看器且零新增本地任务
    jobs_before = len(list_project_tasks(automation, project_id))
    rd.press_keycode(KEY_ESC)
    dom.wait_selector(automation, "[data-testid=video-editor-modal]", "trim modal escaped", absent=True)
    dom.wait_selector(automation, "[data-testid=media-viewer-stage]", "viewer restored on historical V1 after trim cancel", visible=True)
    assert len(list_project_tasks(automation, project_id)) == jobs_before

    # 2. 在已还原的历史 V1 查看器经舞台右键菜单「编辑」子菜单打开 VideoEditorModal -> 指针拖拽 + Shift+方向键调整区间并提交
    stage_rect = dom.rect_of(automation, "[data-testid=media-viewer-stage]")
    dom.context_menu(
        automation,
        "[data-testid=media-viewer-stage]",
        client_point=(stage_rect["left"] + stage_rect["width"] * 0.5, stage_rect["top"] + stage_rect["height"] * 0.45),
    )
    dom.open_viewer_stage_edit_submenu(automation, rd=rd)
    dom.wait_selector(automation, "[data-testid=viewer-stage-trim-video]", "viewer stage trim item", visible=True)
    rd.click_selector(automation, "[data-testid=viewer-stage-trim-video]")
    dom.wait_selector(automation, "[data-testid=media-viewer]", "viewer closed from stage menu", absent=True)
    _wait_modal_video_ready(automation, "viewer stage trim modal")

    # 真实 RemoteDesktop 指针拖拽起点手柄并验证视频暂停、输入与时长实时联动
    start_handle = dom.rect_of(automation, "[data-testid=video-trim-handle-start]")
    track_rect = dom.rect_of(automation, "[data-testid=video-trim-timeline-track]")
    rd.drag_pointer(
        automation,
        (start_handle["left"] + start_handle["width"] * 0.5, start_handle["top"] + start_handle["height"] * 0.5),
        (track_rect["left"] + track_rect["width"] * 0.22, start_handle["top"] + start_handle["height"] * 0.5),
        steps=6,
    )
    wait_for(
        automation,
        "const v=document.querySelector('[data-testid=video-trim-video]');"
        "const btn=document.querySelector('[data-testid=video-trim-confirm]');"
        "const h=document.querySelector('[data-testid=video-trim-handle-start]');"
        "return Boolean(v&&v.paused&&btn&&!btn.disabled&&Number(h?.getAttribute('aria-valuenow'))>500);",
        "dragged start handle paused preview and enabled submit",
    )

    before_key_ms = int(
        automation.eval("return Number(document.querySelector('[data-testid=video-trim-handle-start]').getAttribute('aria-valuenow'));")
    )
    rd.press_keycode(KEY_RIGHT, shift=True)
    wait_for(
        automation,
        "const cur=Number(document.querySelector('[data-testid=video-trim-handle-start]').getAttribute('aria-valuenow'));"
        f"return cur>={before_key_ms + 900};",
        "Shift+ArrowRight nudges start handle by 1s",
    )
    automation.eval("document.querySelector('[data-testid=video-trim-handle-end]').focus();return true;")
    rd.press_keycode(KEY_LEFT, shift=True)
    wait_for(
        automation,
        "const cur=Number(document.querySelector('[data-testid=video-trim-handle-end]').getAttribute('aria-valuenow'));"
        "return cur<8500;",
        "Shift+ArrowLeft nudges end handle by 1s",
    )
    dom.set_input(automation, "video-trim-start-input", "00:02.000")
    dom.set_input(automation, "video-trim-end-input", "00:05.000")
    wait_for(
        automation,
        "return document.querySelector('[data-testid=video-trim-duration]')?.textContent?.trim()==='00:03.000'"
        "&&!document.querySelector('[data-testid=video-trim-confirm]')?.disabled;",
        "exact 00:02.000 - 00:05.000 trim range set",
    )
    ctx.capture_scene(automation, "video-editing-03-trim-modal.png")

    before_map = canvas_entries_by_id(automation, project_id)
    known_task_ids = {str(j["id"]) for j in list_project_tasks(automation, project_id)}
    rd.click_selector(automation, "[data-testid=video-trim-confirm]")
    dom.wait_selector(automation, "[data-testid=video-editor-modal]", "trim modal closed on submit", absent=True)
    dom.wait_selector(automation, "[data-testid=canvas-notice]", "trim queued notice shown", visible=True)

    v1_job = wait_until(
        lambda: next(
            (
                job
                for job in list_project_tasks(automation, project_id)
                if str(job.get("id")) not in known_task_ids
                and job.get("operation") == "video_trim"
                and job.get("source_node_id") == mv_video_id
                and job.get("status") == "succeeded"
            ),
            None,
        ),
        "historical V1 trim job succeeded",
        timeout=30.0,
    )
    clip_id = str(v1_job["output_node_id"])
    wait_for(
        automation,
        f"return Boolean(document.querySelector('[data-id=\"{clip_id}\"]'))"
        f"&&Boolean(document.querySelector('.react-flow__edge[data-id=\"{mv_video_id}->{clip_id}\"]'));",
        "trimmed V1 clip node and reference edge rendered",
    )
    after_map = canvas_entries_by_id(automation, project_id)
    assert len(after_map) == len(before_map) + 1
    clip_entry = after_map[clip_id]
    mv_entry = after_map[mv_video_id]
    assert clip_entry["node"]["name"] == f"{mv_before['name']} · 片段", clip_entry["node"]["name"]
    assert clip_entry["node"]["type"] == "video" and clip_entry["node"]["type_locked"] is True
    assert clip_entry["node"]["media"]["has_derivation"] is True and clip_entry["node"]["media"]["has_metadata"] is False
    assert clip_entry["x"] >= mv_entry["x"] + mv_entry["width"] - 0.5
    assert_no_overlap_with(clip_entry, list(after_map.values()), "trimmed V1 clip overlap")

    mv_after = dom.get_node(automation, mv_video_id)
    assert mv_after["selected_version_id"] == v2_id and mv_after["current_asset_id"] == v2_asset_id
    assert sha256_hex(lookup_asset_disk_path(db_path, media_root, v1_asset_id)) == v1_sha
    assert len(list_cloud_tasks(automation, project_id)) == tasks_before

    _verify_trim_derivation_db(
        db_path,
        media_root,
        clip_id,
        expected_source_asset_id=v1_asset_id,
        expected_start_ms=2000,
        expected_end_ms=5000,
        expected_has_audio=False,
        expected_size=(320, 180),
    )
    _verify_trim_source_info_drawer_lite(
        automation,
        ctx,
        clip_id,
        expected_audio_label="无音轨",
        expected_size_text="320×180",
    )

    open_task_list(automation, rd)
    job_id = str(v1_job["id"])
    dom.wait_selector(automation, f'[data-testid="task-item-{job_id}"]', "completed local job card", visible=True)
    assert dom.text_of(automation, f'[data-testid="task-item-{job_id}"] [data-testid="task-item-operation"]') == "截取视频片段"
    assert_task_list_popover_layout(automation, "zh 1280x860 task list completed")
    rd.click_selector(automation, f'[data-testid="task-item-{job_id}"] [data-testid="task-item-main"]')
    dom.wait_selector(automation, "[data-testid=task-list-popover]", "task list closed after focusing clip", absent=True)
    wait_for(
        automation,
        f"const sel=[...document.querySelectorAll('.react-flow__node.selected')].map(n=>n.dataset.id);"
        f"return sel.length===1&&sel[0]==={json.dumps(clip_id)};",
        "clicking completed local job focused clip node",
    )
    return clip_id


def run_local_job_progress_cancel_quit_and_undo_flow(
    automation: Automation,
    ctx: SuiteContext,
    rd: RemoteDesktopSession,
    project_id: str,
    db_path: Path,
    media_root: Path,
    temp_path: Path,
    move_target_id: str,
) -> None:
    """验收代表性 FFmpeg 实时进度、源节点不锁定、退出确认保护、取消零残留，以及撤销后异步落地不清空重做栈"""
    stress_path = temp_path / "stress-audio-720p.mp4"
    make_transcode_stress_mp4(stress_path, duration_s=45)
    stress_video_id = dom.add_node_at(automation, "video", 200, 420)
    stress_asset_id = dom.import_node_media(automation, stress_video_id, stress_path)
    wait_for(
        automation,
        f"const v=document.querySelector('[data-id=\"{stress_video_id}\"] video');"
        "return Boolean(v&&v.getAttribute('src')&&v.readyState>=1);",
        "stress video ready",
    )
    dom.click(automation, "[data-testid=zoom-fit]")
    dom.wait_viewport_stable(automation, "fit before stress trim")
    local_tasks_tmp = db_path.parent / "tmp" / "local-tasks"
    blobs_before = blobs_count(db_path)
    nodes_before = len(canvas_entries_by_id(automation, project_id))

    # 1. 画布 Node Action Bar「编辑 -> 截取视频片段」发起长时截取 -> 实时进度 + 源节点不锁定 + 退出确认拦截 + 中途取消零残留
    dom.click_node_action_edit(automation, stress_video_id, "trim-video", rd=rd)
    _wait_modal_video_ready(automation, "canvas stress trim modal")
    dom.set_input(automation, "video-trim-start-input", "00:01.000")
    dom.set_input(automation, "video-trim-end-input", "00:43.000")
    wait_for(
        automation,
        "return !document.querySelector('[data-testid=video-trim-confirm]')?.disabled;",
        "stress trim submit enabled",
    )
    rd.click_selector(automation, "[data-testid=video-trim-confirm]")
    dom.wait_selector(automation, "[data-testid=video-editor-modal]", "stress trim modal closed", absent=True)

    assert automation.eval(
        f"return document.querySelector('[data-id=\"{stress_video_id}\"] .canvas-node')?.dataset.taskLocked!=='true';"
    ), "local media job must not lock source video node"

    open_task_list(automation, rd)
    dom.wait_selector(automation, "[data-testid=task-summary-active]", "active summary badge", visible=True)
    cancel_job = wait_until(
        lambda: next(
            (
                j
                for j in list_project_tasks(automation, project_id)
                if j.get("operation") == "video_trim"
                and j.get("source_node_id") == stress_video_id
                and j.get("status") == "running"
            ),
            None,
        ),
        "stress job running",
        timeout=15.0,
        interval=0.08,
    )
    cancel_job_id = str(cancel_job["id"])
    card_sel = f'[data-testid="task-item-{cancel_job_id}"]'
    dom.wait_selector(automation, card_sel, "running local job card", visible=True)
    progress_val = wait_until(
        lambda: automation.eval(
            f"const c=document.querySelector({json.dumps(card_sel)});"
            "if(!c||c.dataset.taskStatus!=='running')return null;"
            "const bar=c.querySelector('[role=progressbar]');"
            "const v=Number(bar?.getAttribute('aria-valuenow'));"
            "const chip=c.textContent||'';"
            "return (Number.isFinite(v)&&v>=1&&v<=99&&chip.includes('%'))?{v,chip}:null;"
        ),
        "running progress badge and progressbar updating",
        timeout=10.0,
        interval=0.08,
    )
    assert 1 <= progress_val["v"] <= 99, progress_val
    chip_text = automation.eval(
        f"const c=document.querySelector({json.dumps(card_sel)});"
        "const chips=[...c.querySelectorAll('span')].map(s=>s.textContent.trim());"
        "return chips.find(t=>t.startsWith('生成中 ·'))||'';"
    )
    assert RUNNING_PROGRESS_ZH_RE.match(chip_text), (chip_text, progress_val)
    assert_task_list_popover_layout(automation, "zh 1280x860 task list running")
    ctx.capture_scene(automation, "video-editing-05-task-list-running.png")

    quit_payload = _capture_quit_payload(automation, "文件", "退出 Kurobako")
    expected_quit = {
        "title": QUIT_TITLE_ZH,
        "message": QUIT_MESSAGE_ZH_1,
        "buttons": QUIT_BUTTONS_ZH,
        "count": 1,
    }
    assert quit_payload == expected_quit, (quit_payload, expected_quit)

    rd.click_selector(automation, f'[data-testid="task-action-cancel-{cancel_job_id}"]')
    wait_local_job(automation, project_id, cancel_job_id, lambda j: j.get("status") == "cancelled", "local job cancelled")
    dom.wait_selector(automation, "[data-testid=task-summary-active]", "active summary cleared", absent=True)
    leftover = list(local_tasks_tmp.iterdir()) if local_tasks_tmp.exists() else []
    assert leftover == [], f"expected zero leftover temp entries after cancel, got {leftover}"
    assert len(canvas_entries_by_id(automation, project_id)) == nodes_before
    assert blobs_count(db_path) == blobs_before
    close_task_list(automation, rd)

    # 2. 撤销后等待足够长的异步转码落地再重做：保持 25s 720p 重编码窗口确保撤销时任务仍处于 active 状态
    before_move = canvas_entries_by_id(automation, project_id)[move_target_id]
    moved_x = before_move["x"] + 120
    moved_y = before_move["y"] + 60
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
        "helper node moved before undo+trim test",
    )

    dom.click_node_action_edit(automation, stress_video_id, "trim-video", rd=rd)
    _wait_modal_video_ready(automation, "undo preservation trim modal")
    dom.set_input(automation, "video-trim-start-input", "00:01.000")
    dom.set_input(automation, "video-trim-end-input", "00:26.000")
    wait_for(
        automation,
        "return !document.querySelector('[data-testid=video-trim-confirm]')?.disabled;",
        "undo test trim submit enabled",
    )
    rd.click_selector(automation, "[data-testid=video-trim-confirm]")
    dom.wait_selector(automation, "[data-testid=video-editor-modal]", "undo test trim modal closed", absent=True)

    active_job = wait_until(
        lambda: next(
            (
                j
                for j in list_project_tasks(automation, project_id)
                if j.get("id") != cancel_job_id
                and j.get("operation") == "video_trim"
                and j.get("source_node_id") == stress_video_id
                and j.get("status") in ("queued", "running", "archiving")
            ),
            None,
        ),
        "second trim job active before undo",
        timeout=10.0,
        interval=0.05,
    )
    audio_job_id = str(active_job["id"])

    ensure_focus(automation, rd)
    rd.press_keycode(KEY_Z, ctrl=True)
    wait_for(
        automation,
        f"const s=await window.mygo.call('Undo.State',{json.dumps(project_id)});"
        "return s.can_redo===true&&s.next_redo_kind==='move_nodes';",
        "move_nodes pushed to redo stack while trim active",
    )

    audio_job = wait_local_job(
        automation, project_id, audio_job_id, lambda j: j.get("status") == "succeeded", "audio-bearing trim succeeded", timeout=45.0,
    )
    audio_clip_id = str(audio_job["output_node_id"])
    wait_for(
        automation,
        f"return Boolean(document.querySelector('[data-id=\"{audio_clip_id}\"]'))"
        f"&&Boolean(document.querySelector('.react-flow__edge[data-id=\"{stress_video_id}->{audio_clip_id}\"]'));",
        "audio clip node and reference edge landed",
    )

    # 关键不变量：异步落地绝不清空重做栈
    undo_state = dom.mygo_call(automation, "Undo.State", project_id)
    assert undo_state["can_redo"] is True and undo_state["next_redo_kind"] == "move_nodes", undo_state

    ensure_focus(automation, rd)
    rd.press_keycode(KEY_Z, ctrl=True, shift=True)
    wait_for(
        automation,
        f"const m=new DOMMatrixReadOnly(getComputedStyle(document.querySelector('[data-id=\"{move_target_id}\"]')).transform);"
        f"return Math.abs(m.m41-{moved_x})<0.5&&Math.abs(m.m42-{moved_y})<0.5;",
        "redo restored moved helper node after async trim commit",
    )
    assert dom.exists(automation, f'[data-id="{audio_clip_id}"]')
    assert dom.exists(automation, f'.react-flow__edge[data-id="{stress_video_id}->{audio_clip_id}"]')
    leftover_after = list(local_tasks_tmp.iterdir()) if local_tasks_tmp.exists() else []
    assert leftover_after == [], f"expected zero leftover temp entries after completion, got {leftover_after}"

    _verify_trim_derivation_db(
        db_path,
        media_root,
        audio_clip_id,
        expected_source_asset_id=stress_asset_id,
        expected_start_ms=1000,
        expected_end_ms=26000,
        expected_has_audio=True,
        expected_size=(1280, 720),
    )
