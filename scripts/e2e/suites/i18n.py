"""领域套件 9：多语言（en / zh-Hans / en-XA）启动同步、退出确认与核心界面布局验收"""

from __future__ import annotations

import json
import os
from pathlib import Path
from typing import Any

from e2e import dom, media_fixtures, providers
from e2e.fake_provider import FakeProviderServer
from e2e.i18n_checks import (
    assert_layout_clean as _assert_layout_clean,
    assert_no_cjk as _assert_no_cjk,
    verify_batch_export_i18n as _verify_batch_export_i18n,
    verify_canvas_connection_visibility_i18n as _verify_canvas_connection_visibility_i18n,
    verify_canvas_minimap_i18n as _verify_canvas_minimap_i18n,
    verify_canvas_redo_i18n as _verify_canvas_redo_i18n,
    verify_canvas_search_i18n as _verify_canvas_search_i18n,
    verify_image_crop_i18n as _verify_image_crop_i18n,
    verify_image_inpaint_i18n as _verify_image_inpaint_i18n,
    verify_project_delete_blocked_i18n as _verify_project_delete_blocked_i18n,
    verify_project_management_i18n as _verify_project_management_i18n,
    verify_version_branch_i18n as _verify_version_branch_i18n,
    verify_video_extract_frame_i18n as _verify_video_extract_frame_i18n,
    wait_card_id_by_title as _wait_card_id_by_title,
)
from e2e.image_annotate_flow import (
    verify_image_annotate_i18n_and_viewer as _verify_image_annotate_i18n_and_viewer,
)
from e2e.harness import (
    Automation,
    SuiteContext,
    isolated_desktop,
    make_app_env,
    restore_from_tray,
    start_app,
    tray_menu_labels,
    wait_for,
    wait_until,
    window_visible,
)
from e2e.remote_desktop import KEY_ESC, RemoteDesktopSession


QUIT_MESSAGE_EN_1 = (
    "There is 1 task still in progress. Quitting will interrupt unsent locally queued tasks "
    "and any queued or running local media jobs, while tasks already sent remotely will resume "
    "on the next launch."
)
QUIT_MESSAGE_EN_2 = (
    "There are 2 tasks still in progress. Quitting will interrupt unsent locally queued tasks "
    "and any queued or running local media jobs, while tasks already sent remotely will resume "
    "on the next launch."
)
QUIT_MESSAGE_ZH_2 = (
    "当前仍有 2 个进行中的任务，退出后将中断本地未发出的排队任务以及排队或运行中的本地媒体处理任务，"
    "已发往远端的任务会在下次启动时继续接回"
)
QUIT_MESSAGE_XA_2 = (
    "[Ţĥéŕé åŕé 2 ţåšķš šţîļļ îñ þŕöĝŕéšš. Ǫûîţţîñĝ ŵîļļ îñţéŕŕûþţ ûñšéñţ ļöçåļļý "
    "ǫûéûéð ţåšķš åñð åñý ǫûéûéð öŕ ŕûññîñĝ ļöçåļ ɱéðîå ĵöƀš, ŵĥîļé ţåšķš åļŕéåðý "
    "šéñţ ŕéɱöţéļý ŵîļļ ŕéšûɱé öñ ţĥé ñéẋţ ļåûñçĥ. one two three four five six "
    "seven eight nine ten eleven twelve thirteen fourteen]"
)

LOCALE_CASES: dict[str, dict[str, Any]] = {
    "en": {
        "html_lang": "en",
        "menu_file": "File",
        "menu_quit": "Quit Kurobako",
        "tray_show": "Show Kurobako",
        "new_project": "New Project",
        "search_placeholder": "Search projects",
        "settings": "Settings",
        "generate_aria": "Generate",
        "viewer_aria": "Media viewer",
        "quit_title": "Quit Kurobako?",
        "quit_buttons": ["Cancel", "Quit"],
        "quit_message_1": QUIT_MESSAGE_EN_1,
        "quit_message_2": QUIT_MESSAGE_EN_2,
        "card_counts": "0 nodes · 0 assets",
        "card_updated_prefix": "Edited ",
        "card_updated_title_prefix": "Updated ",
        "card_created_title_prefix": "Created ",
        "sort_label": "Sort projects",
        "sort_updated": "Recently edited",
        "sort_created": "Date created",
        "sort_name": "Name",
        "section_pinned": "Pinned",
        "section_all": "All Projects",
        "pin": "Pin",
        "unpin": "Unpin",
        "pin_aria": "Pin project {name}",
        "unpin_aria": "Unpin project {name}",
        "menu_aria": "Menu for project {name}",
        "more_aria": "More actions for project {name}",
        "more_title": "More actions",
        "menu_open": "Open",
        "menu_rename": "Rename F2",
        "menu_duplicate": "Duplicate",
        "menu_delete": "Delete Del",
        "duplicate_suffix": "Copy",
        "duplicate_toast": 'Duplicated as "{name}"',
        "toast_dismiss_aria": "Dismiss duplicate notice",
        "open_action": "Open",
        "delete_title": "Delete project permanently?",
        "delete_description": 'This permanently removes "{name}", including its canvas, nodes, project assets, and project library',
        "delete_global_note": "Assets, prompts, and design sheets saved in the Global Library are kept",
        "delete_confirm": "Delete permanently",
        "delete_cancel": "Cancel",
        "delete_open": "Open project",
        "delete_close_aria": "Close delete project dialog",
        "delete_blocked": "Project still has unfinished tasks",
        "reclaim_warning": "Project deleted, but some files could not be cleaned up",
        "reclaim_warning_dismiss_aria": "Dismiss deletion warning",
        "canvas_search_trigger_aria": "Search nodes and groups (Ctrl+F)",
        "canvas_search_trigger_title": "Search (Ctrl+F)",
        "canvas_search_bar_aria": "Search canvas nodes and groups",
        "canvas_search_input_aria": "Search node and group names",
        "canvas_search_input_placeholder": "Search nodes or groups",
        "canvas_search_prev_aria": "Previous match (Shift+Enter)",
        "canvas_search_prev_title": "Previous (Shift+Enter)",
        "canvas_search_next_aria": "Next match (Enter)",
        "canvas_search_next_title": "Next (Enter)",
        "canvas_search_close_aria": "Close search",
        "canvas_search_status_empty": "No matching nodes or groups",
        "canvas_search_status_match": "1 of 1 matches",
        "canvas_connection_visibility_trigger_all": "Connections: Show all",
        "canvas_connection_visibility_trigger_focused": "Connections: Current node only",
        "canvas_connection_visibility_trigger_hidden": "Connections: Hide all",
        "canvas_connection_visibility_all": "Show all",
        "canvas_connection_visibility_focused": "Current node only",
        "canvas_connection_visibility_hidden": "Hide all",
        "canvas_minimap_toggle_aria": "Toggle minimap",
        "canvas_minimap_toggle_title": "Minimap",
        "canvas_minimap_aria": "Canvas minimap",
        "canvas_minimap_collapse_aria": "Hide minimap",
        "redo_summary_prefix": "Redid: ",
        "redo_move_action": "Move nodes",
        "nothing_to_redo": "Nothing to redo",
        "branch_version": "Branch to New Node",
        "branch_created_prefix": 'Branched V1 to "',
        "branch_detail_separator": "; ",
        "branch_fallback_missing": "metadata missing, used default config",
        "batch_export_toolbar": "Export Outputs",
        "batch_export_selection_item": "Export Selected Outputs...",
        "batch_export_source_canvas": "Canvas Nodes",
        "batch_export_source_assets": "Project Assets",
        "batch_export_filter_all": "All",
        "batch_export_filter_video": "Video",
        "batch_export_filter_image": "Image",
        "batch_export_filter_audio": "Audio",
        "batch_export_filter_text": "Text",
        "batch_export_generated_only": "Generated only",
        "batch_export_duplicate_hint": "Duplicate · merged",
        "batch_export_summary_planned_1": "1 file to export",
        "batch_export_summary_deduped_1": "1 duplicate merged",
        "batch_export_submit_1": "Choose folder & export (1)",
        "batch_export_result_exported_1": "1 exported",
        "batch_export_result_deduped_1": "1 duplicate skipped",
        "batch_export_result_dir_label": "Output folder",
        "batch_export_result_files_label": "Exported files",
        "batch_export_open_folder": "Open Folder",
        "batch_export_done": "Done",
        "batch_export_back": "Back to list",
        "batch_export_retry_new_dir": "Choose another folder & retry",
        "batch_export_err_target_invalid": "Cannot overwrite the managed media file",
        "canvas_menu_crop": "Crop",
        "media_action_edit": "Edit",
        "canvas_menu_annotate": "Annotate",
        "canvas_menu_angle": "Change Angle",
        "image_editor_crop_title": "Crop Image",
        "image_editor_annotate_title": "Annotate Image",
        "image_editor_aspect_free": "Free",
        "image_editor_aspect_original": "Original",
        "image_editor_crop_confirm": "Confirm Crop",
        "image_editor_annotate_confirm": "Confirm Annotation",
        "image_editor_cancel": "Cancel",
        "viewer_source_info_label": "Source Info",
        "viewer_derivation_op_crop": "Image Crop",
        "viewer_grid_view": "Grid View",
        "viewer_save_as": "Save As",
        "viewer_metadata_label": "Asset Metadata",
        "shared_close": "Close",
        "crop_created_prefix": 'Created cropped node "',
        "canvas_menu_inpaint": "Inpaint",
        "image_editor_inpaint_title": "Image Inpaint",
        "image_editor_inpaint_brush": "Brush",
        "image_editor_inpaint_eraser": "Eraser",
        "image_editor_inpaint_clear": "Clear",
        "image_editor_inpaint_prompt_placeholder": "Describe what to change in the painted area...",
        "image_editor_inpaint_confirm": "Start Inpaint",
        "viewer_metadata_label": "Asset Metadata",
        "inpaint_created_prefix": 'Created inpainted node "',
        "canvas_menu_extract_frame": "Extract Frame",
        "canvas_menu_extract_frame_current": "Current Frame",
        "canvas_menu_extract_frame_first": "First Frame",
        "canvas_menu_extract_frame_last": "Last Frame",
        "extract_frame_created_prefix": 'Created frame node "',
        "viewer_derivation_op_video_extract_frame": "Extract Video Frame",
        "viewer_derivation_video_extract_frame_params": "Frame Extraction Parameters",
        "viewer_derivation_param_frame_mode": "Frame Mode",
        "viewer_derivation_param_frame_timestamp": "Timestamp",
        "viewer_derivation_param_source_video_size": "Source Video Size",
        "viewer_derivation_param_source_duration": "Source Duration",
        "viewer_derivation_frame_mode_first": "First Frame",
        "viewer_derivation_role_source_video": "Source video",
        "pseudo": False,
    },
    "zh-Hans": {
        "html_lang": "zh-Hans",
        "menu_file": "文件",
        "menu_quit": "退出 Kurobako",
        "tray_show": "显示 Kurobako",
        "new_project": "新建项目",
        "search_placeholder": "搜索项目名称",
        "settings": "设置",
        "quit_title": "确认退出 Kurobako",
        "quit_buttons": ["取消", "确认退出"],
        "quit_message_2": QUIT_MESSAGE_ZH_2,
        "card_counts": "0 节点 · 0 素材",
        "card_updated_prefix": "编辑于 ",
        "card_updated_title_prefix": "更新于 ",
        "card_created_title_prefix": "创建于 ",
        "sort_label": "排序项目",
        "sort_updated": "最近编辑",
        "sort_created": "创建时间",
        "sort_name": "名称",
        "section_pinned": "已置顶",
        "section_all": "全部项目",
        "pin": "置顶",
        "unpin": "取消置顶",
        "pin_aria": "置顶项目 {name}",
        "unpin_aria": "取消置顶项目 {name}",
        "menu_aria": "项目 {name} 菜单",
        "more_aria": "项目 {name} 的更多操作",
        "more_title": "更多操作",
        "menu_open": "打开",
        "menu_rename": "重命名 F2",
        "menu_duplicate": "复制",
        "menu_delete": "删除 Del",
        "duplicate_suffix": "副本",
        "duplicate_toast": "已复制为「{name}」",
        "toast_dismiss_aria": "关闭复制提示",
        "open_action": "打开",
        "delete_title": "永久删除项目？",
        "delete_description": "将永久删除「{name}」的画布、节点、本项目素材与项目资源库",
        "delete_global_note": "已存入全局资源库的素材、提示词与设定卡将保留",
        "delete_confirm": "永久删除",
        "delete_cancel": "取消",
        "delete_open": "打开项目",
        "delete_close_aria": "关闭删除项目弹窗",
        "delete_blocked": "项目仍有关联的未终结任务",
        "reclaim_warning": "项目已删除，但部分文件未清理完成",
        "reclaim_warning_dismiss_aria": "关闭删除警告",
        "canvas_search_trigger_aria": "搜索节点和编组 (Ctrl+F)",
        "canvas_search_trigger_title": "搜索 (Ctrl+F)",
        "canvas_search_bar_aria": "搜索画布节点和编组",
        "canvas_search_input_aria": "搜索节点和编组名称",
        "canvas_search_input_placeholder": "搜索节点或编组",
        "canvas_search_prev_aria": "上一个匹配 (Shift+Enter)",
        "canvas_search_prev_title": "上一个 (Shift+Enter)",
        "canvas_search_next_aria": "下一个匹配 (Enter)",
        "canvas_search_next_title": "下一个 (Enter)",
        "canvas_search_close_aria": "关闭搜索",
        "canvas_search_status_empty": "没有匹配的节点或编组",
        "canvas_search_status_match": "第 1 个，共 1 个匹配项",
        "canvas_connection_visibility_trigger_all": "连线显示：全部显示",
        "canvas_connection_visibility_trigger_focused": "连线显示：仅当前节点",
        "canvas_connection_visibility_trigger_hidden": "连线显示：全部隐藏",
        "canvas_connection_visibility_all": "全部显示",
        "canvas_connection_visibility_focused": "仅当前节点",
        "canvas_connection_visibility_hidden": "全部隐藏",
        "canvas_minimap_toggle_aria": "显示或隐藏小地图",
        "canvas_minimap_toggle_title": "小地图",
        "canvas_minimap_aria": "画布小地图",
        "canvas_minimap_collapse_aria": "收起小地图",
        "redo_summary_prefix": "已重做：",
        "redo_move_action": "移动节点",
        "nothing_to_redo": "没有可重做的操作",
        "branch_version": "拉出为独立节点",
        "branch_created_prefix": "已将 V1 拉出为独立节点「",
        "branch_detail_separator": "；",
        "branch_fallback_missing": "元数据缺失，已使用默认配置",
        "batch_export_toolbar": "导出成果",
        "batch_export_selection_item": "导出选中成果…",
        "batch_export_source_canvas": "画布节点",
        "batch_export_source_assets": "本项目素材",
        "batch_export_filter_all": "全部",
        "batch_export_filter_video": "视频",
        "batch_export_filter_image": "图片",
        "batch_export_filter_audio": "音频",
        "batch_export_filter_text": "文本",
        "batch_export_generated_only": "仅已生成",
        "batch_export_duplicate_hint": "重复素材 · 已合并",
        "batch_export_summary_planned_1": "将导出 1 个文件",
        "batch_export_summary_deduped_1": "已合并 1 项重复",
        "batch_export_submit_1": "选择目录并导出（1）",
        "batch_export_result_exported_1": "成功 1 项",
        "batch_export_result_deduped_1": "跳过重复 1 项",
        "batch_export_result_dir_label": "目标目录",
        "batch_export_result_files_label": "已导出文件",
        "batch_export_open_folder": "打开文件夹",
        "batch_export_done": "完成",
        "batch_export_back": "返回清单",
        "batch_export_retry_new_dir": "更换目录并重试",
        "batch_export_err_target_invalid": "导出目标无效，不能覆盖受管媒体文件",
        "canvas_menu_crop": "裁剪",
        "media_action_edit": "编辑",
        "canvas_menu_annotate": "批注",
        "canvas_menu_angle": "改变视角",
        "image_editor_crop_title": "裁剪图片",
        "image_editor_annotate_title": "批注图片",
        "image_editor_aspect_free": "自由",
        "image_editor_aspect_original": "原图",
        "image_editor_crop_confirm": "确认裁剪",
        "image_editor_annotate_confirm": "确认批注",
        "image_editor_cancel": "取消",
        "viewer_source_info_label": "来源信息",
        "viewer_derivation_op_crop": "图片裁剪",
        "viewer_grid_view": "网格视图",
        "viewer_save_as": "另存为",
        "viewer_metadata_label": "生成信息",
        "shared_close": "关闭",
        "crop_created_prefix": "已创建裁剪节点「",
        "canvas_menu_inpaint": "局部重绘",
        "image_editor_inpaint_title": "局部重绘",
        "image_editor_inpaint_brush": "画笔",
        "image_editor_inpaint_eraser": "橡皮擦",
        "image_editor_inpaint_clear": "清空选区",
        "image_editor_inpaint_prompt_placeholder": "描述希望修改涂抹区域的内容...",
        "image_editor_inpaint_confirm": "开始重绘",
        "viewer_metadata_label": "生成信息",
        "inpaint_created_prefix": "已创建局部重绘节点「",
        "canvas_menu_extract_frame": "提取帧",
        "canvas_menu_extract_frame_current": "提取当前帧",
        "canvas_menu_extract_frame_first": "提取首帧",
        "canvas_menu_extract_frame_last": "提取尾帧",
        "extract_frame_created_prefix": "已创建抽帧节点「",
        "viewer_derivation_op_video_extract_frame": "视频抽帧",
        "viewer_derivation_video_extract_frame_params": "抽帧参数",
        "viewer_derivation_param_frame_mode": "抽帧方式",
        "viewer_derivation_param_frame_timestamp": "提取时间点",
        "viewer_derivation_param_source_video_size": "源视频尺寸",
        "viewer_derivation_param_source_duration": "源视频时长",
        "viewer_derivation_frame_mode_first": "首帧",
        "viewer_derivation_role_source_video": "原视频",
        "pseudo": False,
    },
    "en-XA": {
        "html_lang": "en-XA",
        "menu_file": "[Ƒîļé one]",
        "menu_quit": "[Ǫûîţ Ķûŕöƀåķö one two]",
        "tray_show": "[Šĥöŵ Ķûŕöƀåķö one two]",
        "new_project": "[Ñéŵ Þŕöĵéçţ one two]",
        "search_placeholder": "[Šéåŕçĥ þŕöĵéçţš one two]",
        "settings": "[Šéţţîñĝš one]",
        "generate_aria": "[Ĝéñéŕåţé one]",
        "viewer_aria": "[Ṁéðîå ṽîéŵéŕ one two]",
        "quit_title": "[Ǫûîţ Ķûŕöƀåķö? one two]",
        "quit_buttons": ["[Çåñçéļ one]", "[Ǫûîţ one]"],
        "quit_message_2": QUIT_MESSAGE_XA_2,
        "pseudo": True,
    },
}

def _assert_html_lang(automation: Automation, expected: str) -> None:
    actual = automation.eval(
        "return {lang: document.documentElement.lang, dir: document.documentElement.dir};"
    )
    if actual != {"lang": expected, "dir": "ltr"}:
        raise AssertionError(f"document language = {actual}, want lang={expected!r} dir='ltr'")


def _create_provider(automation: Automation, base_url: str) -> dict[str, Any]:
    return providers.create_minimax_provider(
        automation,
        "MiniMax Demo",
        base_url=base_url,
        api_key="i18n-e2e-key",
        models=("image-01", "MiniMax-H3-Image", "MiniMax-H3-Max"),
    )


def _submit_queued_task(
    automation: Automation, project_id: str, provider_id: str, prompt: str, index: int
) -> str:
    result = automation.eval(
        f"""
        const projectID = {json.dumps(project_id)};
        const providerID = {json.dumps(provider_id)};
        const prompt = {json.dumps(prompt)};
        const created = await window.mygo.call("Projects.CreateCanvasNode", projectID, "video", {180 + index * 280}, 420);
        const config = await window.mygo.call("Nodes.UpdateNodeConfig", created.node.id, {{
          provider_id: providerID,
          model_id: "MiniMax-H3-Max",
          input_mode: "text-to-video",
          prompt: [{{ type: "text", text: prompt }}],
        }});
        if (!config.evaluated || config.evaluated.model_status !== "available") {{
          throw new Error("node config evaluated model_status=" + JSON.stringify(config.evaluated && config.evaluated.model_status));
        }}
        const task = await window.mygo.call("Nodes.SubmitNodeTask", created.node.id);
        return task.id;
        """
    )
    return str(result)


def _wait_active_tasks(automation: Automation, project_id: str, expected: int, label: str) -> None:
    terminal = {"succeeded", "failed", "cancelled", "abandoned"}

    def ready() -> bool:
        tasks = dom.mygo_call(automation, "Generation.GetProjectTasksSnapshot", project_id, 50)["list_tasks"]
        active = [task for task in tasks if task.get("status") not in terminal]
        return len(active) >= expected and all(task.get("status") == "queued" for task in active[:expected])

    wait_until(ready, label, timeout=20.0)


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


def _assert_quit_payload(
    payload: dict[str, Any],
    *,
    title: str,
    message: str,
    buttons: list[str],
    count: int,
    label: str,
) -> None:
    expected = {"title": title, "message": message, "buttons": buttons, "count": count}
    if payload != expected:
        raise AssertionError(f"{label} quit payload = {payload}, want {expected}")


def _assert_core_ui(
    automation: Automation,
    fake: FakeProviderServer,
    tag: str,
    expected: dict[str, Any],
    ctx: SuiteContext,
    temp_path: Path,
) -> dict[str, str]:
    dom.wait_selector(automation, "[data-testid=project-list]", "project list")
    _assert_no_cjk(automation, f"{tag} empty project home")
    _assert_layout_clean(automation, f"{tag} empty project home")
    new_button = dom.text_of(automation, "[data-testid=new-project-button]")
    search_placeholder = automation.eval(
        "return document.querySelector('[data-testid=project-search-input]')?.placeholder ?? '';"
    )
    settings_label = dom.text_of(automation, "[data-testid=open-settings-button]")
    if (
        new_button != expected["new_project"]
        or search_placeholder != expected["search_placeholder"]
        or settings_label != expected["settings"]
    ):
        raise AssertionError(
            f"{tag} home labels = ({new_button!r}, {search_placeholder!r}, {settings_label!r}), "
            f"want ({expected['new_project']!r}, {expected['search_placeholder']!r}, {expected['settings']!r})"
        )
    if expected["pseudo"]:
        if not (new_button.startswith("[") and new_button.endswith("]")):
            raise AssertionError(f"{tag} new project button is not pseudo-localized: {new_button!r}")

    project_id = dom.create_project(automation, "I18n Demo Project")
    dom.back_to_projects(automation)
    dom.wait_selector(automation, f"[data-testid=project-card-{project_id}]", "project card")
    _assert_no_cjk(automation, f"{tag} project home with card")
    _assert_layout_clean(automation, f"{tag} project home with card")
    if tag == "en":
        ctx.capture_visual(automation, "i18n-en-projects.png")
        _verify_project_management_i18n(automation, tag, expected, project_id, "I18n Demo Project")
    dom.open_project(automation, project_id)
    dom.wait_for_saved(automation)

    provider = _create_provider(automation, fake.base_url)
    png = media_fixtures.write_png(temp_path / "i18n-ref.png", 320, 180, (70, 130, 160))
    image_node = dom.add_node(automation, "image")
    dom.import_node_media(automation, image_node, png)
    wait_for(
        automation,
        f"const img=document.querySelector('[data-id=\"{image_node}\"] img');"
        "return !!img && img.complete && img.naturalWidth===320;",
        "imported image ready",
    )
    dom.add_node(automation, "text")
    wait_for(automation, "return document.querySelectorAll('.react-flow__node').length===2;", "two canvas nodes")
    workspace_settings = automation.eval(
        "const el=document.querySelector('[data-testid=workspace-settings-button]');"
        "if(!el)return null;"
        "return {text:(el.textContent||'').trim(),aria:el.getAttribute('aria-label'),"
        "title:el.getAttribute('title'),legacy:!!document.querySelector('[data-testid=hud-providers-button]')};"  # allow-removed-testid: verify legacy topbar button stays absent
    )
    if workspace_settings is None:
        raise AssertionError(f"{tag} workspace settings button missing")
    if (
        workspace_settings["text"] != ""
        or workspace_settings["aria"] != expected["settings"]
        or workspace_settings["title"] != expected["settings"]
        or workspace_settings["legacy"]
    ):
        raise AssertionError(
            f"{tag} workspace settings button = {workspace_settings}, want label {expected['settings']!r} without visible text or legacy button"
        )
    _assert_no_cjk(automation, f"{tag} canvas workspace")
    _assert_layout_clean(automation, f"{tag} canvas workspace")

    dom.open_config(automation, image_node)
    dom.choose_model(automation, provider["id"], "image-01")
    dom.wait_config_idle(automation)
    wait_for(
        automation,
        "const b=document.querySelector('[data-testid=configuration-generate]');"
        f"return b?.getAttribute('aria-label')==={json.dumps(expected['generate_aria'])};",
        "generate action label",
    )
    _assert_no_cjk(automation, f"{tag} generation panel")
    _assert_layout_clean(automation, f"{tag} generation panel")
    if expected["pseudo"]:
        footer = dom.text_of(automation, "[data-testid=configuration-footer]")
        if "[Îɱåĝé one]" not in footer:
            raise AssertionError(f"{tag} generation footer missing pseudo node type: {footer!r}")
    else:
        footer = dom.text_of(automation, "[data-testid=configuration-footer]")
        if "Image" not in footer:
            raise AssertionError(f"{tag} generation footer missing node type: {footer!r}")
    if tag == "en":
        ctx.capture_visual(automation, "i18n-en-workspace-panel.png")
    elif tag == "en-XA":
        ctx.capture_visual(automation, "i18n-en-XA-workspace-panel.png")
    dom.close_config(automation)

    card_rect = dom.rect_of(automation, f'[data-id="{image_node}"] .node-main-card')
    dom.double_click(
        automation,
        f'[data-id="{image_node}"] .node-main-card',
        point=(card_rect["left"] + card_rect["width"] * 0.82, card_rect["top"] + card_rect["height"] * 0.18),
    )
    dom.wait_selector(automation, "[data-testid=media-viewer]", "media viewer", visible=True)
    wait_for(
        automation,
        "const img=document.querySelector('[data-testid=media-viewer] img');"
        "return !!img && img.complete && img.naturalWidth===320;",
        "viewer image ready",
    )
    viewer_aria = automation.eval(
        "return document.querySelector('[data-testid=media-viewer]')?.getAttribute('aria-label') ?? '';"
    )
    if viewer_aria != expected["viewer_aria"]:
        raise AssertionError(f"{tag} viewer aria-label = {viewer_aria!r}, want {expected['viewer_aria']!r}")
    _assert_no_cjk(automation, f"{tag} media viewer")
    _assert_layout_clean(automation, f"{tag} media viewer")
    if tag == "en":
        ctx.capture_visual(automation, "i18n-en-viewer.png")
    dom.press_escape(automation, "[data-testid=media-viewer]")
    dom.wait_selector(automation, "[data-testid=media-viewer]", "media viewer close", absent=True)
    return {"project": project_id, "provider": provider["id"]}


def _verify_tray_restore(
    automation: Automation, session, env: dict[str, str], label: str, tag: str
) -> None:
    dom.flush_pending(automation)
    dom.wait_for_saved(automation)
    automation.eval("await window.mygo.window.close(); return true;")
    wait_until(lambda: window_visible(automation) is False, f"{tag} window hidden to tray", timeout=5.0)
    restore_from_tray(session.pid, label=label, bus_address=env["DBUS_SESSION_BUS_ADDRESS"])
    wait_until(lambda: window_visible(automation) is True, f"{tag} tray restore", timeout=5.0)


def _run_locale(
    ctx: SuiteContext,
    tag: str,
    expected: dict[str, Any],
    fake: FakeProviderServer,
) -> None:
    with ctx.make_temp_dir(prefix=f"kb-i18n-{tag.lower()[:3]}-") as temp:
        temp_path = Path(temp)
        socket_path = temp_path / "automation.sock"
        env = make_app_env(
            os.environ.copy(),
            temp_path / "config",
            temp_path / "data",
            socket_path,
            extra={**ctx.extra_env, "MYGO_LOCALE": tag},
        )
        with isolated_desktop(temp_path, env):
            session = start_app(
                ctx.app,
                env,
                socket_path,
                temp_path / "app.log",
                wait_selector="[data-testid=project-list]",
            )
            try:
                automation = session.automation
                _assert_html_lang(automation, expected["html_lang"])
                if tag in ("en", "en-XA"):
                    state = _assert_core_ui(automation, fake, tag, expected, ctx, temp_path)
                else:
                    new_button = dom.text_of(automation, "[data-testid=new-project-button]")
                    search_placeholder = automation.eval(
                        "return document.querySelector('[data-testid=project-search-input]')?.placeholder ?? '';"
                    )
                    if new_button != expected["new_project"] or search_placeholder != expected["search_placeholder"]:
                        raise AssertionError(
                            f"{tag} home labels = ({new_button!r}, {search_placeholder!r}), "
                            f"want ({expected['new_project']!r}, {expected['search_placeholder']!r})"
                        )
                    project_id = dom.create_project(automation, "I18n Demo Project")
                    dom.wait_for_saved(automation)
                    dom.back_to_projects(automation)
                    _verify_project_management_i18n(automation, tag, expected, project_id, "I18n Demo Project")
                    dom.open_project(automation, project_id)
                    dom.wait_for_saved(automation)
                    provider = _create_provider(automation, fake.base_url)
                    state = {"project": project_id, "provider": provider["id"]}

                _verify_canvas_connection_visibility_i18n(automation, tag, expected)
                _verify_canvas_minimap_i18n(automation, tag, expected)
                _verify_canvas_search_i18n(automation, tag, expected)
                _verify_canvas_redo_i18n(automation, tag, expected, state["project"])
                _verify_image_crop_i18n(automation, tag, expected, temp_path)
                _verify_image_inpaint_i18n(automation, tag, expected, temp_path)
                _verify_image_annotate_i18n_and_viewer(
                    automation, tag, expected, session.pid, state["provider"], temp_path
                )
                _verify_video_extract_frame_i18n(
                    automation, tag, expected, state["provider"]
                )
                _verify_version_branch_i18n(automation, tag, expected, session.pid, temp_path)
                _verify_batch_export_i18n(
                    automation,
                    tag,
                    expected,
                    state["provider"],
                    temp_path,
                    return_to_project_id=state["project"],
                )
                _verify_tray_restore(automation, session, env, expected["tray_show"], tag)
                project_id, provider_id = state["project"], state["provider"]
                _submit_queued_task(automation, project_id, provider_id, "queued task 1", 0)
                _wait_active_tasks(automation, project_id, 1, f"{tag} first active task")
                payload_one = _capture_quit_payload(automation, expected["menu_file"], expected["menu_quit"])
                if payload_one.get("count") != 1:
                    raise AssertionError(f"{tag} first quit payload count = {payload_one}")
                if tag == "en":
                    _assert_quit_payload(
                        payload_one,
                        title=expected["quit_title"],
                        message=expected["quit_message_1"],
                        buttons=expected["quit_buttons"],
                        count=1,
                        label=f"{tag} singular",
                    )

                _submit_queued_task(automation, project_id, provider_id, "queued task 2", 1)
                _wait_active_tasks(automation, project_id, 2, f"{tag} two active tasks")
                payload_two = _capture_quit_payload(automation, expected["menu_file"], expected["menu_quit"])
                _assert_quit_payload(
                    payload_two,
                    title=expected["quit_title"],
                    message=expected["quit_message_2"],
                    buttons=expected["quit_buttons"],
                    count=2,
                    label=f"{tag} plural",
                )
                if tag in ("en", "zh-Hans"):
                    _verify_project_delete_blocked_i18n(automation, project_id, tag, expected)

                with RemoteDesktopSession(env) as rd:
                    if not automation.eval("return document.hasFocus();"):
                        rd.press_tab()
                        wait_for(automation, "return document.hasFocus();", "window focus before native dialog")
                    automation.eval("delete window.__kurobakoE2EConfirmQuit; return true;")
                    automation.menu(expected["menu_file"], expected["menu_quit"])
                    wait_until(
                        lambda: automation.eval("return document.hasFocus();") is False,
                        f"{tag} native quit dialog opened",
                        timeout=5.0,
                    )
                    if session.process.poll() is not None or window_visible(automation) is not True:
                        raise AssertionError(f"{tag} native quit dialog closed the window or exited")
                    rd.press_keycode(KEY_ESC)
                    wait_until(
                        lambda: automation.eval("return document.hasFocus();") is True,
                        f"{tag} native quit dialog canceled",
                        timeout=5.0,
                    )
                    if session.process.poll() is not None:
                        raise AssertionError(f"{tag} canceled native quit dialog exited the app")
                    _assert_quit_payload(
                        _capture_quit_payload(automation, expected["menu_file"], expected["menu_quit"]),
                        title=expected["quit_title"],
                        message=expected["quit_message_2"],
                        buttons=expected["quit_buttons"],
                        count=2,
                        label=f"{tag} after native dialog cancel",
                    )

                automation.eval("window.__kurobakoE2EConfirmQuit = () => true; return true;")
                automation.menu(expected["menu_file"], expected["menu_quit"])
                wait_until(
                    lambda: session.process.poll() is not None,
                    f"{tag} quit through localized menu",
                    timeout=10.0,
                )
                if session.process.returncode != 0:
                    raise AssertionError(
                        f"{tag} localized quit exited with status {session.process.returncode}"
                    )
            finally:
                session.close(graceful=False)


def _wait_language_trigger(automation: Automation, label: str) -> None:
    wait_for(
        automation,
        "const el=document.querySelector('[data-testid=settings-language-trigger]');"
        f"return !!el && (el.textContent||'').trim()==={json.dumps(label)};",
        f"settings language trigger {label}",
    )


def _select_settings_language(automation: Automation, option: str) -> None:
    trigger = "[data-testid=settings-language-trigger]"
    dom.wait_selector(automation, trigger, "settings language trigger", visible=True)
    dom.click(automation, trigger)
    option_selector = f"[data-testid=settings-language-option-{option}]"
    dom.wait_selector(automation, option_selector, f"language option {option}", visible=True)
    automation.eval(
        f"const el=document.querySelector({json.dumps(option_selector)});"
        "if(!el)throw new Error('missing language option');el.click();return true;"
    )
    wait_for(
        automation,
        "return !document.querySelector('[data-testid=settings-language-popup]');",
        f"language option {option} popup close",
    )


def _wait_tray_labels(pid: int, bus_address: str, expected: list[str], label: str) -> None:
    last: list[str] | Exception | None = None

    def matches() -> bool:
        nonlocal last
        try:
            last = tray_menu_labels(pid, bus_address)
        except Exception as cause:
            last = cause
            return False
        return last == expected

    try:
        wait_until(matches, label, timeout=10.0)
    except AssertionError as cause:
        raise AssertionError(f"{label}: tray labels = {last}, want {expected}") from cause


def _verify_locale_persistence(ctx: SuiteContext) -> None:
    with ctx.make_temp_dir(prefix="kb-i18n-persist-") as temp:
        temp_path = Path(temp)
        socket_path = temp_path / "automation.sock"
        env = make_app_env(
            os.environ.copy(),
            temp_path / "config",
            temp_path / "data",
            socket_path,
            extra=ctx.extra_env,
        )
        env.pop("MYGO_LOCALE", None)
        env["LANG"] = "en_US.UTF-8"
        env["LC_ALL"] = "en_US.UTF-8"
        env.pop("LANGUAGE", None)
        with isolated_desktop(temp_path, env):
            bus_address = env["DBUS_SESSION_BUS_ADDRESS"]
            session = start_app(
                ctx.app,
                env,
                socket_path,
                temp_path / "first.log",
                wait_selector="[data-testid=project-list]",
            )
            try:
                automation = session.automation
                _assert_html_lang(automation, "en")
                if dom.text_of(automation, "[data-testid=open-settings-button]") != "Settings":
                    raise AssertionError("first launch settings entry is not localized to English")
                if dom.text_of(automation, "[data-testid=new-project-button]") != "New Project":
                    raise AssertionError("first launch new project button is not localized to English")
                initial = dom.mygo_call(automation, "App.GetLocaleSettings")
                if initial.get("chosen_locale") != "" or initial.get("effective_locale") != "en":
                    raise AssertionError(f"first launch locale settings = {initial}")
                _wait_tray_labels(
                    session.pid,
                    bus_address,
                    ["Show Kurobako", "Quit Kurobako"],
                    "first launch tray menu",
                )
                frozen_source = "Frozen Sample"
                dom.create_project(automation, frozen_source)
                dom.wait_for_saved(automation)
                dom.back_to_projects(automation)
                dom.wait_selector(automation, "[data-testid=project-list]", "frozen source home")
                frozen_source_id = _wait_card_id_by_title(automation, frozen_source, "frozen source card")
                wait_for(
                    automation,
                    "return [...document.querySelectorAll('[data-testid=\"project-card-updated\"]')]"
                    ".every(e=>e.textContent.trim().startsWith('Edited '));",
                    "relative time copy in English",
                )
                dom.click(automation, f"[data-testid=project-card-more-{frozen_source_id}]")
                dom.wait_selector(automation, "[data-testid=project-card-menu]", "english duplicate menu", visible=True)
                dom.click(automation, "[data-testid=project-context-duplicate]")
                frozen_en_clone = f"{frozen_source} Copy"
                frozen_en_clone_id = _wait_card_id_by_title(automation, frozen_en_clone, "english duplicate card")
                wait_for(
                    automation,
                    f"return document.activeElement?.getAttribute('data-testid')==={json.dumps(f'open-project-{frozen_en_clone_id}')};",
                    "english duplicate focus",
                )
                dom.wait_selector(
                    automation, "[data-testid=project-duplicate-toast]", "english duplicate toast", visible=True
                )
                wait_for(
                    automation,
                    "return (document.querySelector('[data-testid=\"project-duplicate-toast\"]')?.textContent??'')"
                    f".includes({json.dumps(f'Duplicated as \"{frozen_en_clone}\"')});",
                    "english duplicate toast copy",
                )
                dom.click(automation, "[data-testid=project-duplicate-toast-dismiss]")
                dom.wait_selector(
                    automation, "[data-testid=project-duplicate-toast]", "english toast dismissed", absent=True
                )

                automation.eval(
                    "document.querySelector('[data-testid=open-settings-button]').focus(); return true;"
                )
                dom.click(automation, "[data-testid=open-settings-button]")
                dom.wait_selector(
                    automation, "[data-testid=settings-modal]", "settings modal", visible=True
                )
                _wait_language_trigger(automation, "System")
                _select_settings_language(automation, "zh-Hans")
                wait_for(
                    automation,
                    "return document.documentElement.lang==='zh-Hans' && document.documentElement.dir==='ltr';",
                    "live zh-Hans html lang",
                )
                wait_for(
                    automation,
                    "const modal=document.querySelector('[data-testid=settings-modal]');"
                    "return !!modal && modal.textContent.includes('设置') && modal.textContent.includes('常规') && modal.textContent.includes('供应商');",
                    "settings modal zh-Hans copy",
                )
                wait_for(
                    automation,
                    "return document.querySelector('[data-testid=new-project-button]')?.textContent?.trim()==='新建项目'"
                    " && document.querySelector('[data-testid=open-settings-button]')?.textContent?.trim()==='设置';",
                    "project home live zh-Hans copy",
                )
                wait_for(
                    automation,
                    "const titles=[...document.querySelectorAll('[data-testid=\"project-card-title\"]')].map(e=>e.textContent.trim());"
                    f"return titles.includes({json.dumps(frozen_source)})&&titles.includes({json.dumps(frozen_en_clone)});",
                    "duplicate name frozen after switching to zh-Hans",
                )
                wait_for(
                    automation,
                    f"const b=document.querySelector('[data-testid=\"project-card-more-{frozen_en_clone_id}\"]');"
                    f"return b?.getAttribute('aria-label')==={json.dumps(f'项目 {frozen_en_clone} 的更多操作')};",
                    "clone card chrome localized to zh-Hans",
                )
                dom.read_tooltip(
                    automation,
                    f'[data-testid="project-card-more-{frozen_en_clone_id}"]',
                    "clone card more tooltip localized to zh-Hans",
                    expected="更多操作",
                )
                wait_for(
                    automation,
                    "return document.querySelector('[data-testid=\"project-sort-trigger\"]')?.textContent.trim()==='最近编辑';",
                    "sort trigger localized to zh-Hans",
                )
                wait_for(
                    automation,
                    "return [...document.querySelectorAll('[data-testid=\"project-card-updated\"]')]"
                    ".every(e=>e.textContent.trim().startsWith('编辑于 '));",
                    "relative time copy in zh-Hans",
                )
                _wait_language_trigger(automation, "简体中文")
                _wait_tray_labels(
                    session.pid,
                    bus_address,
                    ["显示 Kurobako", "退出 Kurobako"],
                    "first launch tray menu hot rebuilt to zh-Hans",
                )

                dom.press_escape(automation, "[data-testid=settings-modal]")
                dom.wait_selector(
                    automation,
                    "[data-testid=settings-modal]",
                    "settings modal closed",
                    absent=True,
                )
                wait_for(
                    automation,
                    "return document.activeElement?.getAttribute('data-testid')==='open-settings-button';",
                    "focus restored to settings entry",
                )
                dom.click(automation, f"[data-testid=project-card-more-{frozen_source_id}]")
                dom.wait_selector(automation, "[data-testid=project-card-menu]", "zh-Hans duplicate menu", visible=True)
                dom.click(automation, "[data-testid=project-context-duplicate]")
                frozen_zh_clone = f"{frozen_source} 副本"
                _wait_card_id_by_title(automation, frozen_zh_clone, "zh-Hans duplicate card")
                dom.wait_selector(
                    automation, "[data-testid=project-duplicate-toast]", "zh-Hans duplicate toast", visible=True
                )
                wait_for(
                    automation,
                    "const titles=[...document.querySelectorAll('[data-testid=\"project-card-title\"]')].map(e=>e.textContent.trim());"
                    "const toast=document.querySelector('[data-testid=\"project-duplicate-toast\"]')?.textContent??'';"
                    f"return titles.includes({json.dumps(frozen_en_clone)})&&toast.includes({json.dumps(f'已复制为「{frozen_zh_clone}」')});",
                    "zh-Hans duplicate suffix and frozen English clone name",
                )
                dom.click(automation, "[data-testid=project-duplicate-toast-dismiss]")
                dom.wait_selector(
                    automation, "[data-testid=project-duplicate-toast]", "zh-Hans toast dismissed", absent=True
                )
                automation.menu("文件", "退出 Kurobako")
                wait_until(
                    lambda: session.process.poll() is not None,
                    "first launch quit through localized menu",
                    timeout=10.0,
                )
                if session.process.returncode != 0:
                    raise AssertionError(
                        f"first launch exited with status {session.process.returncode}"
                    )
            finally:
                session.close(graceful=False)

            second = start_app(
                ctx.app,
                env,
                socket_path,
                temp_path / "second.log",
                wait_selector="[data-testid=project-list]",
            )
            try:
                automation = second.automation
                _assert_html_lang(automation, "zh-Hans")
                persisted = dom.mygo_call(automation, "App.GetLocaleSettings")
                if (
                    persisted.get("chosen_locale") != "zh-Hans"
                    or persisted.get("effective_locale") != "zh-Hans"
                ):
                    raise AssertionError(f"second launch locale settings = {persisted}")
                if dom.text_of(automation, "[data-testid=new-project-button]") != "新建项目":
                    raise AssertionError("second launch new project button is not localized to zh-Hans")
                if dom.text_of(automation, "[data-testid=open-settings-button]") != "设置":
                    raise AssertionError("second launch settings entry is not localized to zh-Hans")
                wait_for(
                    automation,
                    "const titles=[...document.querySelectorAll('[data-testid=\"project-card-title\"]')].map(e=>e.textContent.trim());"
                    f"return [{json.dumps(frozen_source)},{json.dumps(frozen_en_clone)},{json.dumps(frozen_zh_clone)}].every(n=>titles.includes(n));",
                    "frozen duplicate names persisted in zh-Hans",
                )
                wait_for(
                    automation,
                    "return document.querySelector('[data-testid=\"project-sort-trigger\"]')?.textContent.trim()==='最近编辑'"
                    " && [...document.querySelectorAll('[data-testid=\"project-card-updated\"]')]"
                    ".every(e=>e.textContent.trim().startsWith('编辑于 '));",
                    "zh-Hans project home copy after restart",
                )
                frozen_en_clone_id = _wait_card_id_by_title(
                    automation, frozen_en_clone, "persisted english clone card"
                )

                dom.click(automation, "[data-testid=open-settings-button]")
                dom.wait_selector(
                    automation, "[data-testid=settings-modal]", "settings modal", visible=True
                )
                _wait_language_trigger(automation, "简体中文")
                _select_settings_language(automation, "system")
                wait_for(
                    automation,
                    "return document.documentElement.lang==='en' && document.documentElement.dir==='ltr';",
                    "system locale resolves to en",
                )
                _wait_language_trigger(automation, "System")
                wait_for(
                    automation,
                    "return document.querySelector('[data-testid=new-project-button]')?.textContent?.trim()==='New Project'"
                    " && document.querySelector('[data-testid=open-settings-button]')?.textContent?.trim()==='Settings';",
                    "project home switched back to English",
                )
                wait_for(
                    automation,
                    "const titles=[...document.querySelectorAll('[data-testid=\"project-card-title\"]')].map(e=>e.textContent.trim());"
                    f"const b=document.querySelector('[data-testid=\"project-card-more-{frozen_en_clone_id}\"]');"
                    f"return [{json.dumps(frozen_source)},{json.dumps(frozen_en_clone)},{json.dumps(frozen_zh_clone)}].every(n=>titles.includes(n))"
                    "&&document.querySelector('[data-testid=\"project-sort-trigger\"]')?.textContent.trim()==='Recently edited'"
                    "&&[...document.querySelectorAll('[data-testid=\"project-card-updated\"]')]"
                    ".every(e=>e.textContent.trim().startsWith('Edited '))"
                    f"&&b?.getAttribute('aria-label')==={json.dumps(f'More actions for project {frozen_en_clone}')};",
                    "frozen duplicate names and English home copy after switching back",
                )
                _wait_tray_labels(
                    second.pid,
                    bus_address,
                    ["Show Kurobako", "Quit Kurobako"],
                    "second launch tray menu hot rebuilt to English",
                )
                dom.press_escape(automation, "[data-testid=settings-modal]")
                dom.wait_selector(
                    automation,
                    "[data-testid=settings-modal]",
                    "settings modal closed",
                    absent=True,
                )
                automation.menu("File", "Quit Kurobako")
                wait_until(
                    lambda: second.process.poll() is not None,
                    "second launch quit through English menu",
                    timeout=10.0,
                )
                if second.process.returncode != 0:
                    raise AssertionError(
                        f"second launch exited with status {second.process.returncode}"
                    )
            finally:
                second.close(graceful=False)


def _verify_batch_export_narrow_i18n(
    ctx: SuiteContext, tag: str, expected: dict[str, Any], fake: FakeProviderServer
) -> None:
    with ctx.make_temp_dir(prefix=f"kb-i18n-exp-{tag.lower()[:3]}-") as temp:
        temp_path = Path(temp)
        socket_path = temp_path / "automation.sock"
        env = make_app_env(
            os.environ.copy(),
            temp_path / "config",
            temp_path / "data",
            socket_path,
            extra={**ctx.extra_env, "MYGO_LOCALE": tag},
        )
        with isolated_desktop(temp_path, env, content_size="860x560"):
            session = start_app(
                ctx.app,
                env,
                socket_path,
                temp_path / "narrow.log",
                wait_selector="[data-testid=project-list]",
            )
            try:
                automation = session.automation
                _assert_html_lang(automation, expected["html_lang"])
                project_id = dom.create_project(automation, "Batch Export Narrow")
                dom.wait_for_saved(automation)
                provider = _create_provider(automation, fake.base_url)
                _verify_canvas_minimap_i18n(automation, tag, expected, label_suffix=" 860x560")
                _verify_image_crop_i18n(automation, tag, expected, temp_path, label_suffix=" 860x560")
                _verify_image_inpaint_i18n(automation, tag, expected, temp_path, label_suffix=" 860x560")
                _verify_image_annotate_i18n_and_viewer(
                    automation,
                    tag,
                    expected,
                    session.pid,
                    provider["id"],
                    temp_path,
                    label_suffix=" 860x560",
                )
                _verify_video_extract_frame_i18n(
                    automation,
                    tag,
                    expected,
                    provider["id"],
                    label_suffix=" 860x560",
                )
                _verify_batch_export_i18n(
                    automation,
                    tag,
                    expected,
                    provider["id"],
                    temp_path,
                    existing_project_id=project_id,
                    label_suffix=" 860x560",
                )
                automation.menu(expected["menu_file"], expected["menu_quit"])
                wait_until(
                    lambda: session.process.poll() is not None,
                    f"{tag} narrow quit through localized menu",
                    timeout=10.0,
                )
                if session.process.returncode != 0:
                    raise AssertionError(
                        f"{tag} narrow quit exited with status {session.process.returncode}"
                    )
            finally:
                session.close(graceful=False)


def run(ctx: SuiteContext) -> None:
    with FakeProviderServer(queued_markers=("queued task",)) as fake:
        for tag, expected in LOCALE_CASES.items():
            _run_locale(ctx, tag, expected, fake)
            _verify_batch_export_narrow_i18n(ctx, tag, expected, fake)
    _verify_locale_persistence(ctx)
