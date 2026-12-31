"""领域套件 10：共用图片编辑视口 CORS 加载、裁剪、涂鸦批注、3D 视角与局部重绘主干验收"""

from __future__ import annotations

import json
import os
from pathlib import Path
import struct
import time
from typing import Any
import zlib

from e2e import db, dom, providers
from e2e.fake_provider import FakeProviderServer
from e2e.harness import (
    CAP_TRUSTED_INPUT,
    Automation,
    SuiteContext,
    isolated_desktop,
    run_in_desktop,
    wait_for,
)

REQUIRED_CAPABILITIES: tuple[str, ...] = (CAP_TRUSTED_INPUT,)
from e2e.image_angle_flow import run_image_angle_flow
from e2e.image_annotate_flow import run_image_annotate_flow
from e2e.image_editor_helpers import (
    VIS_ALL,
    VIS_FOCUSED,
    VIS_HIDDEN,
    boxes_overlap,
    click_editor_footer_button,
    ensure_focus,
    install_new_edge_probe,
    select_visibility,
    wait_editor_ready,
    wait_new_edge_probe_gone,
)
from e2e.media_fixtures import make_png, sha256_hex
from e2e.remote_desktop import BTN_LEFT, KEY_ESC, KEY_SPACE, KEY_Z, RemoteDesktopSession

INPAINT_MODEL_SELECT = "[data-testid=image-inpaint-model-select]"


def _make_quadrant_rgba_png(width: int, height: int) -> bytes:
    """生成带透明象限的四色 8-bit RGBA PNG，用于验证 CORS 像素读取、裁剪区域与 Alpha 保留"""
    def chunk(kind: bytes, data: bytes) -> bytes:
        crc = zlib.crc32(kind + data) & 0xFFFFFFFF
        return struct.pack(">I", len(data)) + kind + data + struct.pack(">I", crc)

    half_x = width // 2
    half_y = height // 2
    top_left = bytes((220, 60, 60, 255))
    top_right = bytes((60, 200, 90, 255))
    bottom_left = bytes((60, 110, 220, 255))
    bottom_right = bytes((240, 200, 60, 0))
    top_row = b"\x00" + top_left * half_x + top_right * (width - half_x)
    bottom_row = b"\x00" + bottom_left * half_x + bottom_right * (width - half_x)
    raw = top_row * half_y + bottom_row * (height - half_y)
    return (
        b"\x89PNG\r\n\x1a\n"
        + chunk(b"IHDR", struct.pack(">IIBBBBB", width, height, 8, 6, 0, 0, 0))
        + chunk(b"IDAT", zlib.compress(raw, 9))
        + chunk(b"IEND", b"")
    )


def _read_png_header(path: Path) -> tuple[int, int, int]:
    data = path.read_bytes()
    assert data.startswith(b"\x89PNG\r\n\x1a\n"), f"not a PNG: {path}"
    width, height, _bit_depth, color_type = struct.unpack(">IIBB", data[16:26])
    return width, height, color_type


def _read_crop_dimensions(automation: Automation) -> tuple[int, int]:
    text = dom.text_of(automation, "[data-testid=image-crop-dimensions]")
    parts = text.split("×")
    assert len(parts) == 2, f"unexpected crop dimensions readout: {text!r}"
    return int(parts[0].strip()), int(parts[1].strip())


def _wait_editor_ready(automation: Automation, expected_w: int, expected_h: int) -> None:
    wait_editor_ready(
        automation, expected_w, expected_h, "[data-testid=image-crop-selection]", "image editor"
    )


def _read_checkerboard_pos(automation: Automation) -> tuple[float, float]:
    rect = automation.eval(
        "const r=document.querySelector('.image-editor-checkerboard').getBoundingClientRect();"
        "return {left:r.left,top:r.top};"
    )
    return float(rect["left"]), float(rect["top"])


def _verify_space_pan(
    automation: Automation, rd: RemoteDesktopSession, label: str
) -> tuple[float, float]:
    stage_rect = dom.rect_of(automation, "[data-testid=image-editor-stage]")
    start = (
        stage_rect["left"] + stage_rect["width"] * 0.5,
        stage_rect["top"] + stage_rect["height"] * 0.5,
    )
    end = (start[0] + 80.0, start[1] + 50.0)
    rd.move_pointer(automation, start[0], start[1])
    before_x, before_y = _read_checkerboard_pos(automation)
    rd.key_down(KEY_SPACE)
    try:
        wait_for(
            automation,
            "return document.querySelector('[data-testid=image-editor-stage]')?.dataset.panMode==='ready';",
            f"{label}: space pan ready",
        )
        rd.pointer_down(BTN_LEFT)
        try:
            wait_for(
                automation,
                "return document.querySelector('[data-testid=image-editor-stage]')?.dataset.panMode==='panning';",
                f"{label}: space pan active",
            )
            for step in range(1, 5):
                frac = step / 4
                rd.move_pointer(
                    automation,
                    start[0] + (end[0] - start[0]) * frac,
                    start[1] + (end[1] - start[1]) * frac,
                )
        finally:
            rd.pointer_up(BTN_LEFT)
    finally:
        rd.key_up(KEY_SPACE)
    wait_for(
        automation,
        "return document.querySelector('[data-testid=image-editor-stage]')?.dataset.panMode==='idle';",
        f"{label}: space pan idle",
    )
    after_x, after_y = _read_checkerboard_pos(automation)
    return after_x - before_x, after_y - before_y


def _wait_inpaint_editor_ready(automation: Automation, expected_w: int, expected_h: int) -> None:
    wait_editor_ready(
        automation, expected_w, expected_h, "[data-testid=image-inpaint-overlay]", "inpaint editor"
    )


def _run_image_inpaint_flow(
    automation: Automation,
    ctx: SuiteContext,
    rd: RemoteDesktopSession,
    fake: FakeProviderServer,
    project_id: str,
    source_id: str,
    source_asset_id: str,
    source_sha: str,
    source_name: str,
    source_before: dict[str, Any],
    source_entry: dict[str, Any],
    existing_entries: list[dict[str, Any]],
    media_root: Path,
    db_path: Path,
) -> None:
    edited_rgb = (18, 220, 235)
    fake.image_edit_output = make_png(400, 300, edited_rgb)
    inpaint_provider = providers.create_minimax_provider(
        automation,
        "MiniMax 工作室",
        base_url=fake.base_url,
        api_key="inpaint-e2e-key",
        models=("MiniMax-H3-Image",),
    )
    inpaint_provider_id = str(inpaint_provider["id"])
    edit_prompt = "Replace the painted top-right area with bright cyan"

    dom.click_node_action_edit(automation, source_id, "inpaint")
    _wait_inpaint_editor_ready(automation, 400, 300)
    assert "局部重绘" in dom.text_of(automation, ".image-editor-header")
    wait_for(
        automation,
        f"const el=document.querySelector({json.dumps(INPAINT_MODEL_SELECT)});"
        "return Boolean(el&&el.textContent.includes('MiniMax-H3-Image')&&el.textContent.includes('MiniMax 工作室'));",
        "inpaint model picker shows MiniMax-H3-Image",
    )
    submit_disabled = automation.eval(
        "const btn=[...document.querySelectorAll('.image-editor-footer button')]"
        ".find(b=>b.textContent.trim()==='生成');"
        "return btn ? btn.disabled : null;"
    )
    assert submit_disabled is True, f"empty mask and prompt must disable submit: {submit_disabled}"

    # 通过真实虚拟指针在右上绿色象限（自然坐标 260..340, 75）涂抹一段选区
    mask_rect = dom.rect_of(automation, ".image-inpaint-mask-canvas")
    paint_start = (
        mask_rect["left"] + mask_rect["width"] * (260.0 / 400.0),
        mask_rect["top"] + mask_rect["height"] * (75.0 / 300.0),
    )
    paint_end = (
        mask_rect["left"] + mask_rect["width"] * (340.0 / 400.0),
        mask_rect["top"] + mask_rect["height"] * (75.0 / 300.0),
    )
    rd.drag_pointer(automation, paint_start, paint_end, steps=10)
    wait_for(
        automation,
        "const btn=document.querySelector('[data-testid=image-inpaint-clear]');"
        "return Boolean(btn&&!btn.disabled);",
        "mask stroke enabled clear button",
    )

    dom.set_input(automation, "", edit_prompt, selector=".image-inpaint-prompt")
    wait_for(
        automation,
        "const btn=[...document.querySelectorAll('.image-editor-footer button')]"
        ".find(b=>b.textContent.trim()==='生成');"
        "return Boolean(btn&&!btn.disabled);",
        "inpaint submit button enabled",
    )
    ctx.capture_scene(automation, "image-editing-03-inpaint-editor.png")

    undo_before = dom.mygo_call(automation, "Undo.State", project_id)
    click_editor_footer_button(automation, rd, "生成")
    dom.wait_selector(automation, "[data-testid=image-editor-stage]", "inpaint editor closed after commit", absent=True)
    wait_for(
        automation,
        f"return document.querySelectorAll('.react-flow__node').length==={len(existing_entries) + 1}"
        "&&Boolean(document.querySelector('[data-testid=canvas-notice]'));",
        "inpainted node and notice rendered",
    )

    existing_ids = {str(entry["node"]["id"]) for entry in existing_entries}
    nodes_after = dom.mygo_call(automation, "Projects.GetCanvas", project_id)["nodes"]
    inpaint_entry = next(entry for entry in nodes_after if str(entry["node"]["id"]) not in existing_ids)
    inpaint_id = str(inpaint_entry["node"]["id"])
    inpaint_name = str(inpaint_entry["node"]["name"])
    assert inpaint_name == f"{source_name} · 局部重绘", inpaint_name
    assert inpaint_entry["node"]["name_is_auto"] is True
    assert inpaint_entry["x"] >= source_entry["x"] + source_entry["width"] - 0.5
    for other in existing_entries:
        assert not boxes_overlap(other, inpaint_entry), (other, inpaint_entry)

    notice_text = dom.text_of(automation, "[data-testid=canvas-notice]")
    assert notice_text == f"已创建局部重绘节点「{inpaint_name}」", notice_text
    assert not dom.exists(automation, "[data-testid=node-configuration-dock]")

    # 等待标准后台 Generation Task 完成并核验节点结果、internal 引导图与 AI Asset Metadata
    inpaint_task = wait_for(
        automation,
        f"const tasks=(await window.mygo.call('Generation.GetProjectTasksSnapshot',{json.dumps(project_id)},50)).list_tasks;"
        f"const t=tasks.find(x=>x.node_id==={json.dumps(inpaint_id)});"
        "return t&&t.status==='succeeded'?t:null;",
        "inpaint generation task succeeded",
        timeout=45.0,
    )
    assert inpaint_task["target_kind"] == "node" and inpaint_task["driver_kind"] == "cloud", inpaint_task
    dom.wait_node_lock(automation, inpaint_id, locked=False)
    inpaint_node = wait_for(
        automation,
        f"const n=await window.mygo.call('Nodes.GetNode',{json.dumps(inpaint_id)});"
        "return n.current_asset_id&&n.version_count===1?n:null;",
        "inpaint node version committed",
    )
    assert inpaint_node["type_locked"] is True
    assert inpaint_node["media"]["has_metadata"] is True
    assert inpaint_node["media"]["has_derivation"] is False
    assert inpaint_node["media"]["width"] == 400 and inpaint_node["media"]["height"] == 300
    assert dom.mygo_call(automation, "Undo.State", project_id)["depth"] == undo_before["depth"]

    fake.verify_inpaint_edit_request(
        expected_model="MiniMax-H3-Image",
        expected_area="1K",
        expected_prompt=edit_prompt,
        expected_size=(400, 300),
        expected_clean_rgb=(60, 200, 90),
        sample_box=(265, 69, 335, 81),
        untouched_points=[
            (20, 20, (220, 60, 60)),
            (20, 280, (60, 110, 220)),
            (220, 20, (60, 200, 90)),
        ],
    )

    source_after = dom.get_node(automation, source_id)
    for key in ("current_asset_id", "selected_version_id", "version_count", "node_references"):
        assert source_after[key] == source_before[key], (key, source_before[key], source_after[key])
    assert source_after.get("task_locked") is not True
    source_asset = dom.mygo_call(automation, "Assets.GetAsset", source_asset_id)
    assert sha256_hex(media_root / source_asset["relative_path"]) == source_sha

    # 校验引导图以 visibility='internal' 写入且排除在项目素材库之外；成图直接使用供应商返回字节
    inpaint_config_refs = dom.get_config(automation, inpaint_id)["references"]
    assert len(inpaint_config_refs) == 2, inpaint_config_refs
    assert inpaint_config_refs[0]["kind"] == "node_reference" and inpaint_config_refs[0]["source_node_id"] == source_id
    assert inpaint_config_refs[1]["kind"] == "independent_asset"
    guide_asset_id = str(inpaint_config_refs[1]["asset_id"])
    guide_vis_rows = db.query_readonly(db_path, "SELECT visibility FROM project_assets WHERE id=?", (guide_asset_id,))
    assert guide_vis_rows == [{"visibility": "internal"}], guide_vis_rows
    visible_asset_ids = {str(item["id"]) for item in dom.mygo_call(automation, "Assets.ListProjectAssets", project_id)}
    assert guide_asset_id not in visible_asset_ids, (guide_asset_id, visible_asset_ids)

    inpaint_asset_id = str(inpaint_node["current_asset_id"])
    inpaint_asset = dom.mygo_call(automation, "Assets.GetAsset", inpaint_asset_id)
    assert inpaint_asset["mime_type"] == "image/png", inpaint_asset
    inpaint_file = media_root / inpaint_asset["relative_path"]
    assert inpaint_file.read_bytes() == fake.image_edit_output, "stored inpaint output must match provider bytes"
    assert dom.mygo_call(automation, "Assets.GetAssetDerivation", inpaint_asset_id) is None
    assert db.query_readonly(db_path, "SELECT 1 FROM asset_derivations WHERE asset_id=?", (inpaint_asset_id,)) == []

    meta = dom.mygo_call(automation, "Assets.GetAssetMetadata", inpaint_asset_id)
    assert meta and meta["model_id"] == "MiniMax-H3-Image", meta
    assert meta["provider_id"] == inpaint_provider_id, meta
    assert meta["input_mode"] == "reference", meta
    meta_prompt = dom.config_prompt_text(meta)
    assert "You are given two aligned images" in meta_prompt and edit_prompt in meta_prompt, meta_prompt
    assert [(i["slot_index"], i["kind"], i["input_asset_id"]) for i in meta["inputs"]] == [
        (0, "image", source_asset_id),
        (1, "image", guide_asset_id),
    ], meta["inputs"]

    # 保留 1 份 AI 生成信息抽屉验收（有「保存提示词」、展示模型/供应商/提示词与应用配置）
    dom.context_menu(automation, f'[data-id="{inpaint_id}"] .node-main-card')
    dom.wait_selector(automation, "[data-testid=node-context-menu]", "inpaint node context menu", visible=True)
    assert dom.exists(automation, "[data-testid=node-context-save-prompt]")
    assert dom.text_of(automation, "[data-testid=node-context-metadata]") == "生成信息"
    dom.click(automation, "[data-testid=node-context-metadata]")
    dom.wait_selector(automation, "[data-testid=viewer-metadata-panel]", "inpaint metadata drawer", visible=True)
    dom.wait_selector(automation, "[data-testid=viewer-metadata-model]", "inpaint metadata model ready", visible=True)
    drawer_check = automation.eval(
        "const panel=document.querySelector('[data-testid=viewer-metadata-panel]');"
        "const title=panel.querySelector('header span').getBoundingClientRect();"
        "const tools=document.querySelector('.viewer-stage-chrome').getBoundingClientRect();"
        "const overlap=Math.min(title.right,tools.right)-Math.max(title.left,tools.left);"
        "return {aria:panel.getAttribute('aria-label'),"
        "model:document.querySelector('[data-testid=viewer-metadata-model]')?.textContent?.trim()??'',"
        "provider:document.querySelector('[data-testid=viewer-metadata-provider]')?.textContent?.trim()??'',"
        "prompt:document.querySelector('[data-testid=viewer-metadata-prompt]')?.textContent?.trim()??'',"
        "hasApply:Boolean(document.querySelector('[data-testid=viewer-apply-config]')),"
        "hasCopyPrompt:Boolean(document.querySelector('[data-testid=viewer-copy-prompt]')),"
        "hasDerivation:Boolean(document.querySelector('[data-testid=viewer-derivation-operation]')),"
        "titleOverlap:overlap};"
    )
    assert drawer_check["aria"] == "生成信息", drawer_check
    assert "MiniMax-H3-Image" in drawer_check["model"], drawer_check
    assert "MiniMax 工作室" in drawer_check["provider"], drawer_check
    assert edit_prompt in drawer_check["prompt"], drawer_check
    assert drawer_check["hasApply"] and drawer_check["hasCopyPrompt"] and not drawer_check["hasDerivation"], drawer_check
    assert drawer_check["titleOverlap"] <= 0.5, drawer_check
    ctx.capture_scene(automation, "image-editing-04-inpaint-source-info.png")
    dom.close_viewer(automation)

    # 删除重绘节点后，internal 引导图仍受产出素材引用保护；删除产出素材后立即回收
    dom.mygo_call(automation, "Projects.DeleteCanvasSelection", project_id, [inpaint_id], [])
    wait_for(
        automation,
        f"return !document.querySelector('[data-id=\"{inpaint_id}\"]');",
        "inpaint node deleted",
    )
    assert db.query_readonly(db_path, "SELECT visibility FROM project_assets WHERE id=?", (guide_asset_id,)) == [
        {"visibility": "internal"}
    ]
    del_result = dom.mygo_call(automation, "Assets.DeleteProjectAsset", inpaint_asset_id, [], False)
    assert del_result.get("deleted") is True, del_result
    assert db.query_readonly(db_path, "SELECT id FROM project_assets WHERE id=?", (guide_asset_id,)) == []
    assert dom.mygo_call(automation, "Nodes.GetNode", source_id)["current_asset_id"] == source_asset_id
    assert sha256_hex(media_root / source_asset["relative_path"]) == source_sha


def _run_image_editing_flow(
    automation: Automation,
    env: dict[str, str],
    ctx: SuiteContext,
    temp_path: Path,
    db_path: Path,
    fake: FakeProviderServer,
) -> None:
    project_id = dom.create_project(automation, f"Image Crop E2E {time.strftime('%H%M%S')}")
    dom.wait_selector(automation, "[data-testid=toolbar-add]", "canvas toolbar ready")
    provider_entry = providers.create_minimax_provider(
        automation,
        "MiniMax 视角验收",
        base_url=fake.base_url,
        models=("image-01", "MiniMax-H3-Image"),
    )
    provider_id = str(provider_entry["id"])

    src_file = temp_path / "quadrant-source.png"
    src_file.write_bytes(_make_quadrant_rgba_png(400, 300))
    source_sha = sha256_hex(src_file)

    source_id = dom.add_node_at(automation, "image", 180, 220)
    source_asset_id = dom.import_node_media(automation, source_id, src_file)
    # 先确保画布无 CORS <img> 完整加载进 WebKitGTK 缓存，验证后续编辑视口 CORS fetch 受 Vary: Origin 保护
    wait_for(
        automation,
        f"const img=document.querySelector('[data-id=\"{source_id}\"] img');"
        "return Boolean(img&&img.complete&&img.naturalWidth===400&&img.naturalHeight===300);",
        "canvas source image cached",
    )
    dom.click(automation, "[data-testid=zoom-level]")
    wait_for(
        automation,
        "return Math.abs(Number(document.querySelector('[data-testid=workspace]').dataset.viewportZoom)-1)<0.01;",
        "zoom 100%",
    )

    source_before = dom.get_node(automation, source_id)
    source_name = str(source_before["name"])
    assert source_name, source_before
    media_root = temp_path / "config" / "Kurobako" / "media"

    with RemoteDesktopSession(env) as rd:
        ensure_focus(automation, rd)

        # 入口 1：画布 Node Action Bar「编辑 -> 裁剪」验证初始焦点、单次 Space 拖拽平移与 Escape 退出
        dom.click_node_action_edit(automation, source_id, "crop")
        _wait_editor_ready(automation, 400, 300)
        assert _read_crop_dimensions(automation) == (400, 300)
        assert "裁剪图片" in dom.text_of(automation, ".image-editor-header")
        wait_for(
            automation,
            "return document.activeElement===document.querySelector('[data-testid=image-editor-stage]');",
            "initial focus lands on editor stage",
        )
        dx1, dy1 = _verify_space_pan(automation, rd, "initial open")
        assert dx1 > 40.0 and dy1 > 25.0, (dx1, dy1)
        rd.press_keycode(KEY_ESC)
        dom.wait_selector(automation, "[data-testid=image-editor-stage]", "editor dismissed by Escape", absent=True)
        assert dom.count(automation, ".react-flow__node") == 1

        # 仅在裁剪处保留 1 遍「全部隐藏」连线 1200ms+150ms 只读回显探针
        select_visibility(automation, rd, VIS_HIDDEN, "连线显示：全部隐藏")

        # 入口 2：共用大查看器（仅此处校验舞台右键「编辑」子菜单顺序与 Escape 退出）
        card_rect = dom.rect_of(automation, f'[data-id="{source_id}"] .node-main-card')
        dom.double_click(
            automation,
            f'[data-id="{source_id}"] .node-main-card',
            point=(card_rect["left"] + card_rect["width"] * 0.8, card_rect["top"] + card_rect["height"] * 0.2),
        )
        dom.wait_selector(automation, "[data-testid=media-viewer]", "source media viewer", visible=True)
        dom.wait_selector(automation, "[data-testid=viewer-edit-button]", "viewer edit button", visible=True)
        stage_rect = dom.rect_of(automation, "[data-testid=media-viewer-stage]")
        dom.context_menu(
            automation,
            "[data-testid=media-viewer-stage]",
            client_point=(stage_rect["left"] + stage_rect["width"] * 0.5, stage_rect["top"] + stage_rect["height"] * 0.5),
        )
        dom.open_viewer_stage_edit_submenu(automation, rd=rd)
        menu_labels = automation.eval(
            "return [...document.querySelectorAll('[data-testid=viewer-stage-edit-menu] [role=menuitem]')]"
            ".map(e=>e.textContent.trim());"
        )
        assert menu_labels == ["裁剪", "批注", "局部重绘", "改变视角"], menu_labels
        rd.press_keycode(KEY_ESC)
        if dom.exists(automation, "[data-testid=viewer-stage-menu]"):
            rd.press_keycode(KEY_ESC)
        dom.wait_selector(automation, "[data-testid=viewer-stage-menu]", "viewer stage menu closed", absent=True)
        assert dom.exists(automation, "[data-testid=media-viewer]")

        dom.click_viewer_edit(automation, "crop", rd=rd)
        dom.wait_selector(automation, "[data-testid=media-viewer]", "viewer closed before editor", absent=True)
        _wait_editor_ready(automation, 400, 300)

        # 切换 1:1 预设（400×300 -> 300×300），真实指针拖动右下角手柄等比缩小
        dom.select_option(automation, "[data-testid=image-crop-aspect-select]", "1:1")
        wait_for(
            automation,
            "return document.querySelector('[data-testid=image-crop-dimensions]')?.textContent?.trim()==='300 × 300';",
            "1:1 preset applied",
        )
        se_rect = dom.rect_of(automation, ".image-crop-handle--se")
        sel_rect = dom.rect_of(automation, "[data-testid=image-crop-selection]")
        start = (se_rect["left"] + se_rect["width"] / 2, se_rect["top"] + se_rect["height"] / 2)
        end = (start[0] - sel_rect["width"] * 0.35, start[1] - sel_rect["height"] * 0.35)
        rd.drag_pointer(automation, start, end, steps=8)
        wait_for(
            automation,
            "const t=document.querySelector('[data-testid=image-crop-dimensions]')?.textContent?.trim()??'';"
            "return t!==''&&t!=='300 × 300'&&t!=='400 × 300';",
            "crop dimensions updated after pointer drag",
        )
        crop_w, crop_h = _read_crop_dimensions(automation)
        assert 16 <= crop_w < 300 and abs(crop_w - crop_h) <= 1, (crop_w, crop_h)
        ctx.capture_scene(automation, "image-editing-01-crop-editor.png")

        install_new_edge_probe(automation, source_id)
        click_editor_footer_button(automation, rd, "保存")
        dom.wait_selector(automation, "[data-testid=image-editor-stage]", "editor closed after confirm", absent=True)
        wait_for(
            automation,
            "return document.querySelectorAll('.react-flow__node').length===2"
            "&&Boolean(document.querySelector('[data-testid=canvas-notice]'));",
            "first crop node and notice rendered",
        )

        canvas_after_first = dom.mygo_call(automation, "Projects.GetCanvas", project_id)
        nodes_after_first = canvas_after_first["nodes"]
        assert len(nodes_after_first) == 2, nodes_after_first
        source_entry = next(entry for entry in nodes_after_first if entry["node"]["id"] == source_id)
        crop1_entry = next(entry for entry in nodes_after_first if entry["node"]["id"] != source_id)
        crop1_id = str(crop1_entry["node"]["id"])
        crop1_name = str(crop1_entry["node"]["name"])

        assert dom.mygo_call(automation, "Generation.GetProjectTasksSnapshot", project_id, 50)["list_tasks"] == []
        assert crop1_name == f"{source_name} · 裁剪", crop1_name
        assert crop1_entry["node"]["name_is_auto"] is True
        assert crop1_entry["node"]["type_locked"] is True
        assert crop1_entry["node"]["media"]["has_metadata"] is False
        assert crop1_entry["node"]["media"]["has_derivation"] is True
        assert crop1_entry["node"]["media"]["width"] == crop_w
        assert crop1_entry["node"]["media"]["height"] == crop_h
        assert crop1_entry["x"] >= source_entry["x"] + source_entry["width"] - 0.5
        assert not boxes_overlap(source_entry, crop1_entry), (source_entry, crop1_entry)

        wait_for(
            automation,
            "const sel=[...document.querySelectorAll('.react-flow__node.selected')].map(n=>n.dataset.id);"
            f"return sel.length===1&&sel[0]==={json.dumps(crop1_id)};",
            "new cropped node single-selected",
        )
        assert not dom.exists(automation, "[data-testid=node-configuration-dock]")
        assert dom.text_of(automation, "[data-testid=canvas-notice]") == f"已创建裁剪节点「{crop1_name}」"

        probe = wait_new_edge_probe_gone(automation, "hidden crop edge reveal retracted")
        assert probe["edgeId"] == f"{source_id}->{crop1_id}", probe
        assert probe["fadingAt"] is not None and float(probe["fadingAt"]) > float(probe["seen"]), probe
        assert 950 <= float(probe["fadingAt"]) - float(probe["seen"]) <= 1850, probe
        assert 80 <= float(probe["gone"]) - float(probe["fadingAt"]) <= 600, probe
        wait_for(automation, "return document.querySelectorAll('.react-flow__edge').length===0;", "hidden again after reveal")

        # 验证原图未修改且裁剪图在页面 CORS 上下文可读到四象限 RGB 与透明通道
        source_after = dom.get_node(automation, source_id)
        for key in ("current_asset_id", "selected_version_id", "version_count", "node_references"):
            assert source_after[key] == source_before[key], (key, source_before[key], source_after[key])
        source_asset = dom.mygo_call(automation, "Assets.GetAsset", source_asset_id)
        crop1_asset = dom.mygo_call(automation, "Assets.GetAsset", crop1_entry["node"]["current_asset_id"])
        assert sha256_hex(media_root / source_asset["relative_path"]) == source_sha
        pw, ph, _color_type = _read_png_header(media_root / crop1_asset["relative_path"])
        assert (pw, ph) == (crop_w, crop_h), (pw, ph, crop_w, crop_h)
        pixel_check = automation.eval(
            f"const res=await fetch({json.dumps(crop1_asset['media_url'])},{{mode:'cors'}});"
            "if(!res.ok)throw new Error('fetch cropped '+res.status);"
            "const blob=await res.blob(),url=URL.createObjectURL(blob);"
            "try{const img=new Image();"
            "await new Promise((ok,bad)=>{img.onload=ok;img.onerror=bad;img.src=url;});"
            "const c=document.createElement('canvas');c.width=img.naturalWidth;c.height=img.naturalHeight;"
            "const ctx=c.getContext('2d');ctx.drawImage(img,0,0);"
            "const data=ctx.getImageData(0,0,c.width,c.height).data;"
            "const at=(x,y)=>{const i=(y*c.width+x)*4;return [data[i],data[i+1],data[i+2],data[i+3]];};"
            "let hasAlpha=false,opaqueCount=0;"
            "for(let i=3;i<data.length;i+=4){if(data[i]===0)hasAlpha=true;else if(data[i]===255)opaqueCount+=1;}"
            "return {w:c.width,h:c.height,len:data.length,hasAlpha,opaqueCount,"
            "topLeft:at(2,2),topRight:at(c.width-3,2),bottomLeft:at(2,c.height-3),bottomRight:at(c.width-3,c.height-3)};"
            "}finally{URL.revokeObjectURL(url);}"
        )
        assert pixel_check["w"] == crop_w and pixel_check["h"] == crop_h and pixel_check["len"] == crop_w * crop_h * 4
        assert pixel_check["hasAlpha"] is True and pixel_check["opaqueCount"] > 0, pixel_check

        def _assert_rgba(actual: list[int], expected: tuple[int, int, int, int], corner: str) -> None:
            for ch, (got, want) in enumerate(zip(actual, expected)):
                assert abs(got - want) <= 2, f"{corner} channel {ch}: got {actual}, want {expected}"

        _assert_rgba(pixel_check["topLeft"], (220, 60, 60, 255), "topLeft")
        _assert_rgba(pixel_check["topRight"], (60, 200, 90, 255), "topRight")
        _assert_rgba(pixel_check["bottomLeft"], (60, 110, 220, 255), "bottomLeft")
        assert pixel_check["bottomRight"][3] == 0, pixel_check

        # 保留 1 份衍生型「来源信息」抽屉验收（裁剪）
        select_visibility(automation, rd, VIS_FOCUSED, "连线显示：仅当前节点")
        wait_for(
            automation,
            f"const e=document.querySelector('.react-flow__edge[data-id=\"{source_id}->{crop1_id}\"]');"
            "return Boolean(e&&!e.classList.contains('is-connection-feedback')&&!e.classList.contains('is-recently-created'));",
            "focused mode shows normal crop edge",
        )
        dom.context_menu(automation, f'[data-id="{crop1_id}"] .node-main-card')
        dom.wait_selector(automation, "[data-testid=node-context-menu]", "crop node context menu", visible=True)
        assert not dom.exists(automation, "[data-testid=node-context-save-prompt]")
        assert dom.text_of(automation, "[data-testid=node-context-metadata]") == "来源信息"
        dom.click(automation, "[data-testid=node-context-metadata]")
        dom.wait_selector(automation, "[data-testid=viewer-metadata-panel]", "source info drawer", visible=True)
        wait_for(
            automation,
            "const img=document.querySelector('[data-testid=metadata-input-0] img');"
            "return Boolean(img&&img.complete&&img.naturalWidth>0);",
            "source asset thumbnail loaded in drawer",
        )
        drawer_check = automation.eval(
            "const panel=document.querySelector('[data-testid=viewer-metadata-panel]');"
            "const title=panel.querySelector('header span').getBoundingClientRect();"
            "const tools=document.querySelector('.viewer-stage-chrome').getBoundingClientRect();"
            "const overlap=Math.min(title.right,tools.right)-Math.max(title.left,tools.left);"
            "return {aria:panel.getAttribute('aria-label'),"
            "op:document.querySelector('[data-testid=viewer-derivation-operation]')?.textContent?.trim()??'',"
            "caption:panel.querySelector('table caption')?.textContent?.trim()??'',"
            "text:panel.textContent??'',"
            "hasApply:Boolean(document.querySelector('[data-testid=viewer-apply-config]')),"
            "hasModel:Boolean(document.querySelector('[data-testid=viewer-metadata-model]')),"
            "hasCopyPrompt:Boolean(document.querySelector('[data-testid=viewer-copy-prompt]')),"
            "titleOverlap:overlap};"
        )
        assert drawer_check["aria"] == "来源信息", drawer_check
        assert "图片裁剪" in drawer_check["op"], drawer_check
        assert drawer_check["caption"] == "裁剪参数", drawer_check
        assert "生成参数" not in drawer_check["text"], drawer_check
        assert f"{crop_w}×{crop_h}" in drawer_check["text"], drawer_check
        assert not drawer_check["hasApply"] and not drawer_check["hasModel"] and not drawer_check["hasCopyPrompt"], drawer_check
        assert drawer_check["titleOverlap"] <= 0.5, drawer_check
        ctx.capture_scene(automation, "image-editing-02-source-info.png")
        dom.close_viewer(automation)

        # 仅对第 1 张裁剪图验收同步衍生项目级 Ctrl+Z / Ctrl+Shift+Z 双向撤销重做
        select_visibility(automation, rd, VIS_ALL, "连线显示：全部显示")
        crop1_refs_before = dom.get_node(automation, crop1_id)["node_references"]
        crop1_slot_before = dom.get_config(automation, crop1_id)["references"][0]["id"]
        ensure_focus(automation, rd)
        rd.press_keycode(KEY_Z, ctrl=True)
        wait_for(
            automation,
            f"return !document.querySelector('[data-id=\"{crop1_id}\"]')&&document.querySelectorAll('.react-flow__node').length===1;",
            "undo removes first crop node",
        )
        assert dom.mygo_call(automation, "Nodes.GetNode", source_id)["current_asset_id"] == source_asset_id
        rd.press_keycode(KEY_Z, ctrl=True, shift=True)
        wait_for(
            automation,
            f"return Boolean(document.querySelector('[data-id=\"{crop1_id}\"]'))&&document.querySelectorAll('.react-flow__node').length===2;",
            "redo restores first crop node",
        )
        crop1_restored = next(
            entry for entry in dom.mygo_call(automation, "Projects.GetCanvas", project_id)["nodes"] if entry["node"]["id"] == crop1_id
        )
        assert crop1_restored["x"] == crop1_entry["x"] and crop1_restored["y"] == crop1_entry["y"]
        assert crop1_restored["node"]["name"] == crop1_entry["node"]["name"]
        assert crop1_restored["node"]["current_asset_id"] == crop1_entry["node"]["current_asset_id"]
        assert dom.get_node(automation, crop1_id)["node_references"] == crop1_refs_before
        assert dom.get_config(automation, crop1_id)["references"][0]["id"] == crop1_slot_before

        run_image_annotate_flow(
            automation,
            rd,
            ctx,
            temp_path,
            db_path,
            project_id,
            source_id,
            source_asset_id,
            src_file,
            source_sha,
            source_name,
            media_root,
        )
        run_image_angle_flow(
            automation,
            rd,
            ctx,
            project_id,
            source_id,
            source_asset_id,
            source_sha,
            source_name,
            media_root,
            fake,
            provider_id,
        )

        # 清理视角供应商，使局部重绘单模型读数从零兼容模型开始
        dom.mygo_call(automation, "Generation.DeleteProvider", provider_id)
        nodes_before_inpaint = dom.mygo_call(automation, "Projects.GetCanvas", project_id)["nodes"]
        _run_image_inpaint_flow(
            automation,
            ctx,
            rd,
            fake,
            project_id,
            source_id,
            source_asset_id,
            source_sha,
            source_name,
            source_before,
            source_entry,
            nodes_before_inpaint,
            media_root,
            db_path,
        )

        dom.flush_pending(automation)
        automation.menu("文件", "退出 Kurobako")


def run(ctx: SuiteContext) -> None:
    """运行域 10 桌面无头验收（单进程共享画布：CORS 缓存重加载、裁剪、批注、3D 视角与局部重绘）"""
    with FakeProviderServer() as fake, ctx.make_temp_dir(prefix="kb-image-edit-") as temp:
        desktop_temp = Path(temp)
        desktop_env = os.environ.copy()
        with isolated_desktop(desktop_temp, desktop_env, content_size="1280x860"):
            run_in_desktop(
                ctx, "kb-image-edit-", "image-editing.log",
                lambda automation, scenario_dir, env, pid: _run_image_editing_flow(
                    automation, env, ctx, scenario_dir, db.database_path_for_pid(pid), fake
                ),
                content_size="1280x860",
                desktop=(desktop_temp, desktop_env),
            )
