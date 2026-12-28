"""截取视频片段与本地 FFmpeg 后台转码队列 E2E 闭环（由 video_editing 套件调用）"""

from __future__ import annotations

import json
from pathlib import Path
import re
import shutil
import subprocess
import time
from typing import Any

from e2e import db, dom
from e2e.harness import Automation, SuiteContext, wait_for, wait_until
from e2e.i18n_checks import assert_layout_clean, assert_no_cjk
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
QUIT_TITLE_EN = "Quit Kurobako?"
QUIT_BUTTONS_EN = ["Cancel", "Quit"]
QUIT_MESSAGE_EN_1 = (
    "There is 1 task still in progress. Quitting will interrupt unsent locally queued tasks "
    "and any queued or running local media jobs, while tasks already sent remotely will resume "
    "on the next launch."
)
RUNNING_PROGRESS_ZH_RE = re.compile(r"^生成中 · \d+%$")
RUNNING_PROGRESS_EN_RE = re.compile(r"^Generating · \d+%$")


def _list_project_tasks(automation: Automation, project_id: str) -> list[dict[str, Any]]:
    return dom.mygo_call(automation, "Generation.GetProjectTasksSnapshot", project_id, 50)["list_tasks"]


def _list_cloud_tasks(automation: Automation, project_id: str) -> list[dict[str, Any]]:
    return [task for task in _list_project_tasks(automation, project_id) if task.get("driver_kind") == "cloud"]


def _lookup_node_asset_disk_info(db_path: Path, media_root: Path, node_id: str) -> dict[str, Any]:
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


def _lookup_asset_disk_path(db_path: Path, media_root: Path, asset_id: str) -> Path:
    rows = db.query_readonly(
        db_path,
        "SELECT b.relative_path FROM project_assets pa JOIN blobs b ON b.id = pa.blob_id WHERE pa.id = ?",
        (asset_id,),
    )
    assert len(rows) == 1, (asset_id, rows)
    return media_root / rows[0]["relative_path"]


def _boxes_overlap(a: dict[str, float], b: dict[str, float]) -> bool:
    return not (
        a["x"] + a["width"] <= b["x"]
        or b["x"] + b["width"] <= a["x"]
        or a["y"] + a["height"] <= b["y"]
        or b["y"] + b["height"] <= a["y"]
    )


def _rects_overlap(a: dict[str, float], b: dict[str, float]) -> bool:
    return not (
        a["right"] <= b["left"] + 0.5
        or b["right"] <= a["left"] + 0.5
        or a["bottom"] <= b["top"] + 0.5
        or b["bottom"] <= a["top"] + 0.5
    )


def _ensure_focus(automation: Automation, rd: RemoteDesktopSession) -> None:
    for _ in range(3):
        if automation.eval("return document.hasFocus();"):
            return
        rd.press_tab()
        time.sleep(0.2)
    raise AssertionError("page never gained keyboard focus")


def _canvas_entries_by_id(automation: Automation, project_id: str) -> dict[str, dict[str, Any]]:
    nodes = dom.mygo_call(automation, "Projects.GetCanvas", project_id)["nodes"]
    return {str(entry["node"]["id"]): entry for entry in nodes}


def _assert_no_overlap_with(entry: dict[str, Any], others: list[dict[str, Any]], label: str) -> None:
    for other in others:
        if other["node"]["id"] == entry["node"]["id"]:
            continue
        assert not _boxes_overlap(other, entry), (label, other, entry)


PALETTE: dict[str, tuple[int, int, int]] = {
    "red": (224, 48, 48),
    "green": (32, 208, 80),
    "blue": (32, 96, 224),
    "yellow": (232, 216, 32),
    "cyan": (32, 208, 224),
    "magenta": (216, 48, 208),
}


def _make_segmented_mp4(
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


def _make_transcode_stress_mp4(path: Path, *, duration_s: int = 45) -> bytes:
    """合成高噪点 720p 带音轨 MP4：夹具以 ultrafast 快速生成，但 video_trim 默认 medium 重编码需数秒以便验收进度、退出拦截与取消"""
    ffmpeg = shutil.which("ffmpeg")
    if not ffmpeg:
        raise RuntimeError("video_editing E2E requires ffmpeg")
    path.parent.mkdir(parents=True, exist_ok=True)
    cmd = [
        ffmpeg, "-y", "-nostdin", "-v", "error",
        "-f", "lavfi", "-i", f"testsrc2=s=1280x720:r=30:d={duration_s}",
        "-f", "lavfi", "-i", f"sine=frequency=440:sample_rate=44100:duration={duration_s}",
        "-vf", "noise=alls=18:allf=t+u",
        "-c:v", "libx264", "-preset", "ultrafast", "-crf", "34", "-pix_fmt", "yuv420p",
        "-c:a", "aac", "-b:a", "64k", "-shortest", "-movflags", "+faststart",
        str(path),
    ]
    subprocess.run(cmd, check=True, stdin=subprocess.DEVNULL, capture_output=True, timeout=30)
    return path.read_bytes()


def _assert_video_trim_modal_layout(
    automation: Automation, label: str, *, check_no_cjk: bool = False
) -> None:
    dom.wait_selector(automation, "[data-testid=video-trim-modal]", f"{label} modal", visible=True)
    if check_no_cjk:
        assert_no_cjk(automation, label)
    assert_layout_clean(automation, label)
    snap = automation.eval(
        """
        const modal = document.querySelector('[data-testid=video-trim-modal]');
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
          '[data-testid=video-trim-stage]',
          '[data-testid=video-trim-play-toggle]',
          '[data-testid=video-trim-playhead-clock]',
          '[data-testid=video-trim-set-in]',
          '[data-testid=video-trim-set-out]',
          '[data-testid=video-trim-reset]',
          '[data-testid=video-trim-timeline-track]',
          '[data-testid=video-trim-start-input]',
          '[data-testid=video-trim-end-input]',
          '[data-testid=video-trim-duration]',
          '.image-editor-footer .image-editor-actions button:first-child',
          '[data-testid=video-trim-confirm]',
        ].map(rectOf);
        const hint = rectOf('[data-testid=video-trim-full-range-hint]');
        const actions = rectOf('.image-editor-actions');
        const fields = [...modal.querySelectorAll('.video-trim-field')].map((el) => {
          const r = el.getBoundingClientRect();
          return { left: r.left, right: r.right, top: r.top, bottom: r.bottom };
        });
        return {
          vw: innerWidth, vh: innerHeight,
          docOverflow: document.documentElement.scrollWidth > innerWidth + 1,
          modal: { left: mr.left, right: mr.right, top: mr.top, bottom: mr.bottom, sw: modal.scrollWidth, cw: modal.clientWidth },
          items, hint, actions, fields,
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
    if snap["hint"] and snap["actions"]:
        assert not _rects_overlap(snap["hint"], snap["actions"]), (label, snap["hint"], snap["actions"])
    for idx, field in enumerate(snap["fields"]):
        for other in snap["fields"][idx + 1 :]:
            assert not _rects_overlap(field, other), (label, snap["fields"])


def _assert_task_list_popover_layout(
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


def _open_task_list(automation: Automation, rd: RemoteDesktopSession) -> None:
    if not dom.exists(automation, "[data-testid=task-list-popover]"):
        rd.click_selector(automation, "[data-testid=task-list-trigger]")
        dom.wait_selector(automation, "[data-testid=task-list-popover]", "task list popover open", visible=True)


def _close_task_list(automation: Automation, rd: RemoteDesktopSession) -> None:
    if dom.exists(automation, "[data-testid=task-list-popover]"):
        rd.press_keycode(KEY_ESC)
        dom.wait_selector(automation, "[data-testid=task-list-popover]", "task list popover close", absent=True)


def _wait_local_job(
    automation: Automation,
    _project_id: str,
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


def _wait_modal_video_ready(automation: Automation, label: str) -> None:
    dom.wait_selector(automation, "[data-testid=video-trim-modal]", f"{label} modal open", visible=True)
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
        "return Boolean(btn&&btn.disabled&&document.querySelector('[data-testid=video-trim-full-range-hint]'));",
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
    info = _lookup_node_asset_disk_info(db_path, media_root, clip_node_id)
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


def _verify_trim_source_info_drawer(
    automation: Automation,
    ctx: SuiteContext,
    clip_node_id: str,
    *,
    locale_zh: bool,
    expected_audio_label: str,
    expected_size_text: str,
    screenshot_name: str | None = None,
) -> None:
    dom.context_menu(automation, f'[data-id="{clip_node_id}"] .node-main-card')
    dom.wait_selector(automation, "[data-testid=node-context-menu]", "trimmed clip context menu", visible=True)
    assert not dom.exists(automation, "[data-testid=node-context-save-prompt]")
    assert dom.text_of(automation, "[data-testid=node-context-metadata]") == (
        "来源信息" if locale_zh else "Source Info"
    )
    dom.click(automation, "[data-testid=node-context-metadata]")
    dom.wait_selector(automation, "[data-testid=viewer-metadata-panel]", "trim source info drawer", visible=True)
    dom.wait_selector(automation, "[data-testid=viewer-derivation-operation]", "trim derivation op", visible=True)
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
    if locale_zh:
        assert drawer["aria"] == "来源信息", drawer
        assert drawer["op"] == "截取视频片段", drawer
        assert drawer["caption"] == "截取参数", drawer
        assert "原视频" in drawer["srcText"] and "原图" not in drawer["srcText"], drawer
    else:
        assert drawer["aria"] == "Source Info", drawer
        assert drawer["op"] == "Trim Video", drawer
        assert drawer["caption"] == "Trim Parameters", drawer
        assert "Source video" in drawer["srcText"], drawer
        assert_no_cjk(automation, "en trim source info drawer")
    by_id = {row["testid"]: row["text"] for row in drawer["paramRows"]}
    assert list(by_id.keys()) == [
        "viewer-parameter-trim_range",
        "viewer-parameter-clip_duration",
        "viewer-parameter-output_size",
        "viewer-parameter-source_duration",
        "viewer-parameter-audio_track",
    ], drawer
    assert expected_size_text in by_id["viewer-parameter-output_size"], by_id
    assert expected_audio_label in by_id["viewer-parameter-audio_track"], by_id
    assert not drawer["hasApply"] and not drawer["hasModel"] and not drawer["hasCopyPrompt"], drawer
    assert drawer["titleScrollWidth"] <= drawer["titleClientWidth"] + 1, drawer
    assert not _rects_overlap(drawer["toolsRect"], drawer["titleRect"]), drawer
    assert not _rects_overlap(drawer["chromeRect"], drawer["titleRect"]), drawer
    assert not _rects_overlap(drawer["toolsRect"], drawer["chromeRect"]), drawer
    assert_layout_clean(automation, f"{'zh' if locale_zh else 'en'} trim source info drawer")
    if screenshot_name:
        ctx.capture_scene(automation, screenshot_name)
    close_sel = "[data-testid=media-viewer] [aria-label=关闭]" if locale_zh else "[data-testid=media-viewer] [aria-label=Close]"
    dom.click(automation, close_sel)
    dom.wait_selector(automation, "[data-testid=media-viewer]", "trim source info viewer close", absent=True)


def _blobs_count(db_path: Path) -> int:
    rows = db.query_readonly(db_path, "SELECT COUNT(*) AS cnt FROM blobs")
    return int(rows[0]["cnt"])


def _run_video_trim_viewer_and_canvas_flow(
    automation: Automation,
    ctx: SuiteContext,
    rd: RemoteDesktopSession,
    project_id: str,
    db_path: Path,
    media_root: Path,
    mv_video_id: str,
    v1_asset_id: str,
) -> str:
    """验收查看器双入口（含历史 V1 预览、先关查看器不叠弹窗）、手柄拖拽/方向键微调、来源信息抽屉与任务列表聚焦"""
    mv_before = dom.get_node(automation, mv_video_id)
    v1_sha = sha256_hex(_lookup_asset_disk_path(db_path, media_root, v1_asset_id))
    v2_id = str(mv_before["selected_version_id"])
    v2_asset_id = str(mv_before["current_asset_id"])
    v1_id = str(node_versions(automation, mv_video_id)[0]["id"])
    tasks_before = len(_list_cloud_tasks(automation, project_id))

    # 1. 打开多版本视频历史 V1 -> 点击大查看器右上圆钮「截取视频片段」 -> 验证查看器先关闭、不叠弹窗
    v1_thumb = f'[data-version-id="{v1_id}"] .version-thumbnail-select'
    if not dom.exists(automation, f"[data-testid=version-strip-{mv_video_id}]"):
        dom.click(automation, f"[data-testid=version-trigger-{mv_video_id}]")
        dom.wait_selector(automation, f"[data-testid=version-strip-{mv_video_id}]", "mv version strip for trim", visible=True)
    dom.wait_selector(automation, v1_thumb, "V1 thumbnail for trim", visible=True)
    dom.context_menu(automation, v1_thumb)
    dom.wait_selector(automation, "[data-testid=version-context-preview]", "version context preview", visible=True)
    dom.click(automation, "[data-testid=version-context-preview]")
    dom.wait_selector(automation, "[data-testid=viewer-trim-video-button]", "viewer trim orb", visible=True)
    rd.click_selector(automation, "[data-testid=viewer-trim-video-button]")
    dom.wait_selector(automation, "[data-testid=media-viewer]", "viewer closed before trim modal", absent=True)
    _wait_modal_video_ready(automation, "viewer orb trim modal")
    _assert_video_trim_modal_layout(automation, "zh 1280x860 trim modal (from orb)")

    # 验证 Escape 取消模态且零新增本地任务
    jobs_before = len(_list_project_tasks(automation, project_id))
    rd.press_keycode(KEY_ESC)
    dom.wait_selector(automation, "[data-testid=video-trim-modal]", "trim modal escaped", absent=True)
    assert len(_list_project_tasks(automation, project_id)) == jobs_before

    # 2. 再次预览历史 V1 -> 经舞台右键菜单打开 VideoTrimModal -> 指针拖拽 + Shift+方向键调整区间并提交
    if not dom.exists(automation, f"[data-testid=version-strip-{mv_video_id}]"):
        dom.click(automation, f"[data-testid=version-trigger-{mv_video_id}]")
        dom.wait_selector(automation, f"[data-testid=version-strip-{mv_video_id}]", "mv version strip reopened", visible=True)
    dom.context_menu(automation, v1_thumb)
    dom.click(automation, "[data-testid=version-context-preview]")
    dom.wait_selector(automation, "[data-testid=media-viewer-stage]", "viewer stage reopened", visible=True)
    stage_rect = dom.rect_of(automation, "[data-testid=media-viewer-stage]")
    dom.context_menu(
        automation,
        "[data-testid=media-viewer-stage]",
        client_point=(stage_rect["left"] + stage_rect["width"] * 0.5, stage_rect["top"] + stage_rect["height"] * 0.45),
    )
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

    # 拖拽起止手柄后应直接获得焦点，无需先 Tab 即可用 Shift+ArrowRight 微调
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

    before_map = _canvas_entries_by_id(automation, project_id)
    known_task_ids = {str(j["id"]) for j in _list_project_tasks(automation, project_id)}
    rd.click_selector(automation, "[data-testid=video-trim-confirm]")
    dom.wait_selector(automation, "[data-testid=video-trim-modal]", "trim modal closed on submit", absent=True)
    dom.wait_selector(automation, "[data-testid=canvas-notice]", "trim queued notice shown", visible=True)

    # 等待历史 V1 静音片段转码完成并右侧无重叠落地
    def find_succeeded_v1_job() -> dict[str, Any] | None:
        jobs = _list_project_tasks(automation, project_id)
        for job in jobs:
            if (
                str(job.get("id")) not in known_task_ids
                and job.get("operation") == "video_trim"
                and job.get("source_node_id") == mv_video_id
                and job.get("status") == "succeeded"
            ):
                return job
        return None

    v1_job = wait_until(find_succeeded_v1_job, "historical V1 trim job succeeded", timeout=30.0)
    clip_id = str(v1_job["output_node_id"])
    wait_for(
        automation,
        f"return Boolean(document.querySelector('[data-id=\"{clip_id}\"]'))"
        f"&&Boolean(document.querySelector('.react-flow__edge[data-id=\"{mv_video_id}->{clip_id}\"]'));",
        "trimmed V1 clip node and reference edge rendered",
    )
    after_map = _canvas_entries_by_id(automation, project_id)
    assert len(after_map) == len(before_map) + 1
    clip_entry = after_map[clip_id]
    mv_entry = after_map[mv_video_id]
    assert clip_entry["node"]["name"] == f"{mv_before['name']} · 片段", clip_entry["node"]["name"]
    assert clip_entry["node"]["type"] == "video" and clip_entry["node"]["type_locked"] is True
    assert clip_entry["node"]["media"]["has_derivation"] is True and clip_entry["node"]["media"]["has_metadata"] is False
    assert clip_entry["x"] >= mv_entry["x"] + mv_entry["width"] - 0.5
    _assert_no_overlap_with(clip_entry, list(after_map.values()), "trimmed V1 clip overlap")

    # 校验原视频节点选中版本 V2、磁盘 V1 SHA-256 与云端任务数零变动
    mv_after = dom.get_node(automation, mv_video_id)
    assert mv_after["selected_version_id"] == v2_id and mv_after["current_asset_id"] == v2_asset_id
    assert sha256_hex(_lookup_asset_disk_path(db_path, media_root, v1_asset_id)) == v1_sha
    assert len(_list_cloud_tasks(automation, project_id)) == tasks_before

    # 校验 SQLite 衍生来源记录（无音轨 has_audio=False）与大查看器「来源信息」抽屉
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
    _verify_trim_source_info_drawer(
        automation,
        ctx,
        clip_id,
        locale_zh=True,
        expected_audio_label="无音轨",
        expected_size_text="320×180",
        screenshot_name="video-editing-04-trim-source-info.png",
    )

    # 打开 TaskListPopover 验证已完成本地任务卡片可点击聚焦新片段节点
    _open_task_list(automation, rd)
    job_id = str(v1_job["id"])
    dom.wait_selector(automation, f'[data-testid="task-item-{job_id}"]', "completed local job card", visible=True)
    assert dom.text_of(automation, f'[data-testid="task-item-{job_id}"] [data-testid="task-item-operation"]') == "截取视频片段"
    _assert_task_list_popover_layout(automation, "zh 1280x860 task list completed")
    rd.click_selector(automation, f'[data-testid="task-item-{job_id}"] [data-testid="task-item-main"]')
    dom.wait_selector(automation, "[data-testid=task-list-popover]", "task list closed after focusing clip", absent=True)
    wait_for(
        automation,
        f"const sel=[...document.querySelectorAll('.react-flow__node.selected')].map(n=>n.dataset.id);"
        f"return sel.length===1&&sel[0]==={json.dumps(clip_id)};",
        "clicking completed local job focused clip node",
    )
    return clip_id


def _run_local_job_progress_cancel_quit_and_undo_flow(
    automation: Automation,
    ctx: SuiteContext,
    rd: RemoteDesktopSession,
    project_id: str,
    db_path: Path,
    media_root: Path,
    temp_path: Path,
    move_target_id: str,
) -> str:
    """验收真实 FFmpeg 实时进度、源节点不锁定、退出确认保护、取消零残留，以及撤销后异步落地不清空重做栈"""
    stress_path = temp_path / "stress-audio-720p.mp4"
    _make_transcode_stress_mp4(stress_path, duration_s=45)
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
    blobs_before = _blobs_count(db_path)
    nodes_before = len(_canvas_entries_by_id(automation, project_id))

    # 1. 画布右键发起长时间截取 -> 实时进度 + 源节点不锁定 + 退出确认拦截 + 中途取消零残留
    dom.context_menu(automation, f'[data-id="{stress_video_id}"] .node-main-card')
    dom.wait_selector(automation, "[data-testid=node-context-trim-video]", "canvas trim menu item", visible=True)
    rd.click_selector(automation, "[data-testid=node-context-trim-video]")
    _wait_modal_video_ready(automation, "canvas stress trim modal")
    dom.set_input(automation, "video-trim-start-input", "00:01.000")
    dom.set_input(automation, "video-trim-end-input", "00:43.000")
    wait_for(
        automation,
        "return !document.querySelector('[data-testid=video-trim-confirm]')?.disabled;",
        "stress trim submit enabled",
    )
    rd.click_selector(automation, "[data-testid=video-trim-confirm]")
    dom.wait_selector(automation, "[data-testid=video-trim-modal]", "stress trim modal closed", absent=True)

    # 确认源节点不被锁定
    assert automation.eval(
        f"return document.querySelector('[data-id=\"{stress_video_id}\"] .canvas-node')?.dataset.taskLocked!=='true';"
    ), "local media job must not lock source video node"

    # 打开顶栏 TaskListPopover 观察真实进度推进
    _open_task_list(automation, rd)
    dom.wait_selector(automation, "[data-testid=task-summary-active]", "active summary badge", visible=True)
    cancel_job = wait_until(
        lambda: next(
            (
                j
                for j in _list_project_tasks(automation, project_id)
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
    _assert_task_list_popover_layout(automation, "zh 1280x860 task list running")
    ctx.capture_scene(automation, "video-editing-05-task-list-running.png")

    # 活跃本地转码期间触发退出确认保护与新中文文案（取消退出保持运行）
    quit_payload = _capture_quit_payload(automation, "文件", "退出 Kurobako")
    expected_quit = {
        "title": QUIT_TITLE_ZH,
        "message": QUIT_MESSAGE_ZH_1,
        "buttons": QUIT_BUTTONS_ZH,
        "count": 1,
    }
    assert quit_payload == expected_quit, (quit_payload, expected_quit)

    # 取消运行中的转码并验证零残留（无临时目录条目、无新增节点、无未提交 Blob）
    rd.click_selector(automation, f'[data-testid="task-action-cancel-{cancel_job_id}"]')
    _wait_local_job(automation, project_id, cancel_job_id, lambda j: j.get("status") == "cancelled", "local job cancelled")
    dom.wait_selector(automation, "[data-testid=task-summary-active]", "active summary cleared", absent=True)
    leftover = list(local_tasks_tmp.iterdir()) if local_tasks_tmp.exists() else []
    assert leftover == [], f"expected zero leftover temp entries after cancel, got {leftover}"
    assert len(_canvas_entries_by_id(automation, project_id)) == nodes_before
    assert _blobs_count(db_path) == blobs_before
    _close_task_list(automation, rd)

    # 2. 撤销后等待异步转码落地再重做：验证不清空重做栈且新片段节点与引用连线完好保留
    before_move = _canvas_entries_by_id(automation, project_id)[move_target_id]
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

    dom.context_menu(automation, f'[data-id="{stress_video_id}"] .node-main-card')
    dom.wait_selector(automation, "[data-testid=node-context-trim-video]", "canvas trim menu item for undo test", visible=True)
    rd.click_selector(automation, "[data-testid=node-context-trim-video]")
    _wait_modal_video_ready(automation, "undo preservation trim modal")
    dom.set_input(automation, "video-trim-start-input", "00:01.000")
    dom.set_input(automation, "video-trim-end-input", "00:26.000")
    wait_for(
        automation,
        "return !document.querySelector('[data-testid=video-trim-confirm]')?.disabled;",
        "undo test trim submit enabled",
    )
    rd.click_selector(automation, "[data-testid=video-trim-confirm]")
    dom.wait_selector(automation, "[data-testid=video-trim-modal]", "undo test trim modal closed", absent=True)

    active_job = wait_until(
        lambda: next(
            (
                j
                for j in _list_project_tasks(automation, project_id)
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

    _ensure_focus(automation, rd)
    rd.press_keycode(KEY_Z, ctrl=True)
    wait_for(
        automation,
        f"const s=await window.mygo.call('Undo.State',{json.dumps(project_id)});"
        "return s.can_redo===true&&s.next_redo_kind==='move_nodes';",
        "move_nodes pushed to redo stack while trim active",
    )

    audio_job = _wait_local_job(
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

    # 执行重做：原编辑恢复且新片段节点与引用连线完好保留
    _ensure_focus(automation, rd)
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

    # 校验带音轨 MP4 衍生来源（has_audio=True -> 「已保留」）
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
    _verify_trim_source_info_drawer(
        automation,
        ctx,
        audio_clip_id,
        locale_zh=True,
        expected_audio_label="已保留",
        expected_size_text="1280×720",
    )
    return stress_video_id


def _run_narrow_locale_trim_flow(
    automation: Automation,
    env: dict[str, str],
    ctx: SuiteContext,
    temp_path: Path,
    db_path: Path,
    *,
    locale_tag: str,
    quit_after: bool = True,
) -> None:
    """在 860×560 窄视口验收 en / zh-Hans 下 VideoTrimModal、TaskListPopover、退出确认文案与来源信息抽屉"""
    is_zh = locale_tag == "zh-Hans"
    menu_file = "文件" if is_zh else "File"
    menu_quit = "退出 Kurobako" if is_zh else "Quit Kurobako"
    project_id = dom.create_project(automation, f"Video Trim Narrow {locale_tag}")
    dom.wait_selector(automation, "[data-testid=toolbar-add]", "narrow canvas toolbar ready")

    stress_path = temp_path / f"narrow-stress-{locale_tag}.mp4"
    short_path = temp_path / f"narrow-short-{locale_tag}.mp4"
    _make_transcode_stress_mp4(stress_path, duration_s=45)
    _make_segmented_mp4(short_path, [("red", 2.0), ("green", 2.0)], with_audio=True)
    media_root = temp_path / "config" / "Kurobako" / "media"

    stress_id = dom.add_node_at(automation, "video", 180, 180)
    stress_asset_id = dom.import_node_media(automation, stress_id, stress_path)
    wait_for(
        automation,
        f"const v=document.querySelector('[data-id=\"{stress_id}\"] video');"
        "return Boolean(v&&v.getAttribute('src')&&v.readyState>=1);",
        f"{locale_tag} narrow stress video ready",
    )
    stress_name = str(dom.get_node(automation, stress_id)["name"])

    with RemoteDesktopSession(env) as rd:
        _ensure_focus(automation, rd)
        # 1. 打开 VideoTrimModal 核验 860×560 窄视口布局与双语文案
        dom.context_menu(automation, f'[data-id="{stress_id}"] .node-main-card')
        dom.wait_selector(automation, "[data-testid=node-context-trim-video]", f"{locale_tag} trim menu", visible=True)
        expected_menu_label = "截取视频片段" if is_zh else "Trim Video"
        assert dom.text_of(automation, "[data-testid=node-context-trim-video]") == expected_menu_label
        rd.click_selector(automation, "[data-testid=node-context-trim-video]")
        _wait_modal_video_ready(automation, f"{locale_tag} 860x560 trim modal")
        _assert_video_trim_modal_layout(automation, f"{locale_tag} 860x560 trim modal", check_no_cjk=not is_zh)
        if not is_zh:
            ctx.capture_scene(automation, "video-editing-06-narrow-en-trim-modal.png")

        # 2. 提交长截取 -> 核验 860×560 TaskListPopover 实时进度、零裁切与双语退出确认 -> 取消
        dom.set_input(automation, "video-trim-start-input", "00:01.000")
        dom.set_input(automation, "video-trim-end-input", "00:43.000")
        wait_for(
            automation,
            "return !document.querySelector('[data-testid=video-trim-confirm]')?.disabled;",
            f"{locale_tag} narrow trim submit enabled",
        )
        rd.click_selector(automation, "[data-testid=video-trim-confirm]")
        dom.wait_selector(automation, "[data-testid=video-trim-modal]", f"{locale_tag} narrow modal closed", absent=True)

        _open_task_list(automation, rd)
        running_job = wait_until(
            lambda: next(
                (
                    j
                    for j in _list_project_tasks(automation, project_id)
                    if j.get("operation") == "video_trim"
                    and j.get("source_node_id") == stress_id
                    and j.get("status") == "running"
                ),
                None,
            ),
            f"{locale_tag} narrow job running",
            timeout=15.0,
            interval=0.08,
        )
        running_id = str(running_job["id"])
        card_sel = f'[data-testid="task-item-{running_id}"]'
        dom.wait_selector(automation, card_sel, f"{locale_tag} narrow running card", visible=True)
        op_want = "截取视频片段" if is_zh else "Trim Video"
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
            f"{locale_tag} narrow progress chip",
            timeout=10.0,
            interval=0.08,
        )
        assert chip_pattern.match(chip_text), chip_text
        _assert_task_list_popover_layout(automation, f"{locale_tag} 860x560 task list running", check_no_cjk=not is_zh)

        quit_payload = _capture_quit_payload(automation, menu_file, menu_quit)
        expected_quit = {
            "title": QUIT_TITLE_ZH if is_zh else QUIT_TITLE_EN,
            "message": QUIT_MESSAGE_ZH_1 if is_zh else QUIT_MESSAGE_EN_1,
            "buttons": QUIT_BUTTONS_ZH if is_zh else QUIT_BUTTONS_EN,
            "count": 1,
        }
        assert quit_payload == expected_quit, (locale_tag, quit_payload, expected_quit)

        rd.click_selector(automation, f'[data-testid="task-action-cancel-{running_id}"]')
        _wait_local_job(automation, project_id, running_id, lambda j: j.get("status") == "cancelled", f"{locale_tag} narrow job cancelled")
        _close_task_list(automation, rd)

        # 3. 英文窄视口额外完成一次短视频截取，核验 " · Clip" 冻结命名与英文「Source Info」抽屉
        if not is_zh:
            short_id = dom.add_node_at(automation, "video", 460, 180)
            short_asset_id = dom.import_node_media(automation, short_id, short_path)
            short_name = str(dom.get_node(automation, short_id)["name"])
            wait_for(
                automation,
                f"const v=document.querySelector('[data-id=\"{short_id}\"] video');"
                "return Boolean(v&&v.getAttribute('src')&&v.readyState>=1);",
                "en narrow short video ready",
            )
            dom.context_menu(automation, f'[data-id="{short_id}"] .node-main-card')
            rd.click_selector(automation, "[data-testid=node-context-trim-video]")
            _wait_modal_video_ready(automation, "en narrow short trim modal")
            dom.set_input(automation, "video-trim-start-input", "00:01.000")
            dom.set_input(automation, "video-trim-end-input", "00:03.000")
            wait_for(
                automation,
                "return !document.querySelector('[data-testid=video-trim-confirm]')?.disabled;",
                "en narrow short trim submit enabled",
            )
            rd.click_selector(automation, "[data-testid=video-trim-confirm]")
            dom.wait_selector(automation, "[data-testid=video-trim-modal]", "en narrow short modal closed", absent=True)
            short_job = wait_until(
                lambda: next(
                    (
                        j
                        for j in _list_project_tasks(automation, project_id)
                        if j.get("operation") == "video_trim"
                        and j.get("source_node_id") == short_id
                        and j.get("status") == "succeeded"
                    ),
                    None,
                ),
                "en narrow short trim succeeded",
                timeout=30.0,
            )
            clip_id = str(short_job["output_node_id"])
            wait_for(
                automation,
                f"return Boolean(document.querySelector('[data-id=\"{clip_id}\"]'));",
                "en narrow clip node rendered",
            )
            clip_node = dom.get_node(automation, clip_id)
            assert clip_node["name"] == f"{short_name} · Clip", (clip_node["name"], short_name, stress_name)
            _verify_trim_derivation_db(
                db_path,
                media_root,
                clip_id,
                expected_source_asset_id=short_asset_id,
                expected_start_ms=1000,
                expected_end_ms=3000,
                expected_has_audio=True,
                expected_size=(320, 180),
            )
            _verify_trim_source_info_drawer(
                automation,
                ctx,
                clip_id,
                locale_zh=False,
                expected_audio_label="Kept",
                expected_size_text="320×180",
            )

        dom.flush_pending(automation)
        if quit_after:
            automation.menu(menu_file, menu_quit)


