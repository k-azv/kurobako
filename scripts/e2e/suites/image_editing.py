"""领域套件 10：共用图片编辑视口 CORS 加载、自由/定比例裁剪、同步建连回显、来源信息抽屉与撤销重做"""

from __future__ import annotations

import base64
import json
import os
from pathlib import Path
import struct
import time
from typing import Any, Callable
import zlib

from e2e import db, dom, providers
from e2e.fake_provider import FakeProviderServer
from e2e.harness import (
    Automation,
    SuiteContext,
    isolated_desktop,
    launch_and_run,
    make_app_env,
    wait_for,
)
from e2e.image_angle_flow import run_image_angle_flow, run_image_angle_narrow_i18n_flow
from e2e.image_annotate_flow import run_image_annotate_flow
from e2e.media_fixtures import decode_png_rgba, make_png, sha256_hex
from e2e.remote_desktop import BTN_LEFT, KEY_ESC, KEY_SPACE, KEY_Z, RemoteDesktopSession

VIS_TRIGGER = "[data-testid=canvas-connection-visibility-trigger]"
VIS_MENU = "[data-testid=canvas-connection-visibility-menu]"
VIS_FOCUSED = "[data-testid=canvas-connection-visibility-focused]"
VIS_HIDDEN = "[data-testid=canvas-connection-visibility-hidden]"
INPAINT_MODEL_READOUT = "[data-testid=image-inpaint-model-readout]"
INPAINT_MODEL_SELECT = "[data-testid=image-inpaint-model-select]"
INPAINT_MODEL_LABELS = (
    "MiniMax-H3-Image · MiniMax 工作室",
    "MiniMax-H3-Image · MiniMax 备用线路",
)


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


def _ensure_focus(automation: Automation, rd: RemoteDesktopSession) -> None:
    for _ in range(3):
        if automation.eval("return document.hasFocus();"):
            return
        rd.press_tab()
        time.sleep(0.2)
    raise AssertionError("page never gained keyboard focus")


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


def _read_crop_dimensions(automation: Automation) -> tuple[int, int]:
    text = dom.text_of(automation, "[data-testid=image-crop-dimensions]")
    parts = text.split("×")
    assert len(parts) == 2, f"unexpected crop dimensions readout: {text!r}"
    return int(parts[0].strip()), int(parts[1].strip())


def _wait_editor_ready(automation: Automation, expected_w: int, expected_h: int) -> None:
    dom.wait_selector(automation, "[data-testid=image-editor-stage]", "image editor stage", visible=True)
    wait_for(
        automation,
        "const img=document.querySelector('[data-testid=image-editor-stage] img');"
        f"return Boolean(img&&img.complete&&img.naturalWidth==={expected_w}&&img.naturalHeight==={expected_h});",
        "image editor CORS image decoded",
        timeout=10.0,
    )
    dom.wait_selector(automation, "[data-testid=image-crop-selection]", "crop selection mounted", visible=True)
    assert dom.exists(automation, ".image-editor-checkerboard"), "transparent checkerboard missing"
    assert not dom.exists(automation, ".image-editor-error-banner"), "unexpected editor error banner"


def _click_editor_button(automation: Automation, rd: RemoteDesktopSession, text: str) -> None:
    rect = automation.eval(
        f"const btn=[...document.querySelectorAll('.image-editor-footer button')]"
        f".find(b=>b.textContent.trim()==={json.dumps(text)});"
        f"if(!btn)throw new Error('missing editor button '+{json.dumps(text)});"
        "btn.scrollIntoView({block:'nearest',inline:'nearest'});"
        "const r=btn.getBoundingClientRect();"
        "return {x:r.left+r.width/2,y:r.top+r.height/2};"
    )
    rd.click_point(automation, float(rect["x"]), float(rect["y"]))


def _install_new_edge_probe(automation: Automation, source_id: str) -> None:
    prefix = json.dumps(f"{source_id}->")
    automation.eval(
        f"const prefix={prefix};"
        "const probe={edgeId:null,seen:null,fadingAt:null,gone:null};"
        "const check=()=>{const el=probe.edgeId"
        "?document.querySelector('.react-flow__edge[data-id=\"'+probe.edgeId+'\"]')"
        ":document.querySelector('.react-flow__edge[data-id^=\"'+prefix+'\"]');"
        "if(el){const recent=el.classList.contains('is-recently-created'),"
        "fading=el.classList.contains('is-recently-created-fading');"
        "if(recent||fading){if(!probe.edgeId)probe.edgeId=el.getAttribute('data-id');"
        "if(probe.seen===null)probe.seen=performance.now();"
        "if(fading&&probe.fadingAt===null)probe.fadingAt=performance.now();}}"
        "else if(probe.seen!==null&&probe.gone===null){probe.gone=performance.now();}};"
        "const mo=new MutationObserver(check);"
        "window.__cropEdgeProbe={probe,mo};"
        "mo.observe(document.body,{subtree:true,childList:true,attributes:true,attributeFilter:['class']});"
        "check();return true;"
    )


def _wait_new_edge_probe_gone(automation: Automation, label: str) -> dict[str, Any]:
    wait_for(
        automation,
        "const s=window.__cropEdgeProbe;return Boolean(s&&s.probe.edgeId&&s.probe.gone!==null);",
        label,
        timeout=5.0,
        interval=0.03,
    )
    probe = automation.eval(
        "const s=window.__cropEdgeProbe;if(!s)return null;s.mo.disconnect();"
        "delete window.__cropEdgeProbe;return s.probe;"
    )
    assert probe is not None, label
    return probe


def _boxes_overlap(a: dict[str, float], b: dict[str, float]) -> bool:
    return not (
        a["x"] + a["width"] <= b["x"]
        or b["x"] + b["width"] <= a["x"]
        or a["y"] + a["height"] <= b["y"]
        or b["y"] + b["height"] <= a["y"]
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
        outline_style = automation.eval(
            "return getComputedStyle(document.querySelector('[data-testid=image-editor-stage]')).outlineStyle;"
        )
        assert outline_style == "none", (label, outline_style)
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
    dom.wait_selector(automation, "[data-testid=image-editor-stage]", "inpaint editor stage", visible=True)
    wait_for(
        automation,
        "const img=document.querySelector('[data-testid=image-editor-stage] img');"
        f"return Boolean(img&&img.complete&&img.naturalWidth==={expected_w}&&img.naturalHeight==={expected_h});",
        "inpaint editor CORS image decoded",
        timeout=10.0,
    )
    dom.wait_selector(automation, "[data-testid=image-inpaint-overlay]", "inpaint overlay mounted", visible=True)
    assert dom.exists(automation, ".image-editor-checkerboard"), "transparent checkerboard missing"
    assert not dom.exists(automation, ".image-editor-error-banner"), "unexpected inpaint error banner"


def _assert_inpaint_model_control_geometry(
    automation: Automation,
    selector: str,
    label: str,
    *,
    min_width: float | None = None,
    max_width: float,
    expect_truncated: bool = False,
) -> dict[str, Any]:
    snapshot = automation.eval(
        f"const el=document.querySelector({json.dumps(selector)});"
        f"if(!el)throw new Error('missing '+{json.dumps(selector)});"
        "const rect=el.getBoundingClientRect();"
        "const descendants=[...el.querySelectorAll('*')].filter(node=>node.getClientRects().length>0).map(node=>{"
        "const r=node.getBoundingClientRect();"
        "const cls=typeof node.className==='string'?node.className:(node.className.baseVal||'');"
        "return {tag:node.tagName,cls:String(cls).slice(0,100),text:(node.textContent||'').trim().slice(0,120),"
        "left:r.left,right:r.right,top:r.top,bottom:r.bottom,width:r.width,height:r.height};});"
        "const cancel=[...document.querySelectorAll('.image-editor-footer .image-editor-actions button')][0];"
        "if(!cancel)throw new Error('missing footer cancel button');"
        "const cr=cancel.getBoundingClientRect(),truncEl=el.querySelector('.truncate'),truncStyle=truncEl?getComputedStyle(truncEl):null;"
        "return {trigger:{left:rect.left,right:rect.right,top:rect.top,bottom:rect.bottom,width:rect.width,height:rect.height},"
        "descendants,cancel:{left:cr.left,right:cr.right,top:cr.top,bottom:cr.bottom,width:cr.width,height:cr.height},"
        "truncate:truncEl?{textOverflow:truncStyle.textOverflow,overflowX:truncStyle.overflowX,"
        "scrollWidth:truncEl.scrollWidth,clientWidth:truncEl.clientWidth}:null,vw:innerWidth,vh:innerHeight};"
    )
    trigger = snapshot["trigger"]
    cancel = snapshot["cancel"]
    assert trigger["width"] > 0 and trigger["height"] > 0, (label, trigger)
    if min_width is not None:
        assert trigger["width"] >= min_width - 0.5, f"{label}: control narrower than {min_width}: {trigger}"
    assert trigger["width"] <= max_width + 0.5, f"{label}: control wider than {max_width}: {trigger}"
    escaping = [
        child for child in snapshot["descendants"]
        if child["right"] > trigger["right"] + 0.5 or child["left"] < trigger["left"] - 0.5
    ]
    assert not escaping, f"{label}: model control content escapes trigger: {escaping}; trigger={trigger}"
    assert trigger["left"] >= -0.5 and trigger["right"] <= snapshot["vw"] + 0.5, (label, trigger, snapshot["vw"])
    assert trigger["top"] >= -0.5 and trigger["bottom"] <= snapshot["vh"] + 0.5, (label, trigger, snapshot["vh"])
    spacing = cancel["left"] - trigger["right"]
    assert spacing > 0.5, f"{label}: overlaps footer actions: spacing={spacing}, trigger={trigger}, cancel={cancel}"
    assert spacing >= 8.0, f"{label}: too close to footer actions: spacing={spacing}, trigger={trigger}, cancel={cancel}"
    truncate = snapshot["truncate"]
    snapshot["truncated"] = False
    if truncate and truncate["clientWidth"] > 2 and truncate["scrollWidth"] > truncate["clientWidth"] + 1:
        assert truncate["textOverflow"] == "ellipsis" and truncate["overflowX"] == "hidden", (label, truncate)
        snapshot["truncated"] = True
    if expect_truncated:
        assert snapshot["truncated"], f"{label}: expected truncated model label, got {truncate}"
    return snapshot


def _assert_inpaint_model_selector_popup(
    automation: Automation,
    rd: RemoteDesktopSession,
    expected_labels: tuple[str, ...],
    *,
    label: str,
) -> None:
    rd.click_selector(automation, INPAINT_MODEL_SELECT)
    dom.wait_selector(automation, ".ui-select-popup[data-open]", f"{label} model selector popup", visible=True)
    wait_for(
        automation,
        f"return document.querySelectorAll('.ui-select-popup[data-open] [role=option]').length==={len(expected_labels)};",
        f"{label} model selector options",
    )
    snapshot = automation.eval(
        "const popup=document.querySelector('.ui-select-popup[data-open]');"
        "if(!popup)throw new Error('missing model selector popup');"
        "const pr=popup.getBoundingClientRect();"
        "const items=[...popup.querySelectorAll('[role=option]')].map(el=>{"
        "const r=el.getBoundingClientRect(),textEl=el.firstElementChild,tr=textEl?textEl.getBoundingClientRect():r;"
        "return {text:(el.textContent||'').trim(),left:r.left,right:r.right,top:r.top,bottom:r.bottom,"
        "width:r.width,height:r.height,scrollWidth:el.scrollWidth,clientWidth:el.clientWidth,"
        "textLeft:tr.left,textRight:tr.right,textTop:tr.top,textBottom:tr.bottom,textWidth:tr.width,textHeight:tr.height,"
        "textScrollWidth:textEl?textEl.scrollWidth:0,textClientWidth:textEl?textEl.clientWidth:0,"
        "textScrollHeight:textEl?textEl.scrollHeight:0,textClientHeight:textEl?textEl.clientHeight:0};});"
        "return {popup:{left:pr.left,right:pr.right,top:pr.top,bottom:pr.bottom,width:pr.width,height:pr.height,"
        "scrollWidth:popup.scrollWidth,clientWidth:popup.clientWidth,scrollHeight:popup.scrollHeight,clientHeight:popup.clientHeight},"
        "items,vw:innerWidth,vh:innerHeight};"
    )
    popup = snapshot["popup"]
    assert popup["width"] > 0 and popup["height"] > 0, (label, popup)
    assert popup["left"] >= -0.5 and popup["right"] <= snapshot["vw"] + 0.5, (label, popup, snapshot["vw"])
    assert popup["top"] >= -0.5 and popup["bottom"] <= snapshot["vh"] + 0.5, (label, popup, snapshot["vh"])
    assert popup["scrollWidth"] <= popup["clientWidth"] + 1, (label, popup)
    items = snapshot["items"]
    assert [item["text"] for item in items] == list(expected_labels), (label, items)
    for item in items:
        assert item["height"] >= 28.0, (label, item)
        assert item["left"] >= popup["left"] - 0.5 and item["right"] <= popup["right"] + 0.5, (label, item, popup)
        assert item["top"] >= popup["top"] - 0.5 and item["bottom"] <= popup["bottom"] + 0.5, (label, item, popup)
        assert item["scrollWidth"] <= item["clientWidth"] + 1, (label, item)
        assert item["textWidth"] > 0 and item["textHeight"] > 0, (label, item)
        assert item["textLeft"] >= item["left"] - 0.5 and item["textRight"] <= item["right"] + 0.5, (label, item)
        assert item["textScrollWidth"] <= item["textClientWidth"] + 1, (label, item)
        assert item["textScrollHeight"] <= item["textClientHeight"] + 1, (label, item)

    rd.click_selector(automation, ".ui-select-popup[data-open] [role=option]:last-child")
    dom.wait_selector(automation, ".ui-select-popup[data-open]", f"{label} model selector popup closed", absent=True)
    wait_for(
        automation,
        f"const el=document.querySelector({json.dumps(INPAINT_MODEL_SELECT)});"
        f"return Boolean(el&&el.textContent.includes({json.dumps(expected_labels[1])}));",
        f"{label} model selector switched to second provider",
    )
    _assert_inpaint_model_control_geometry(
        automation, INPAINT_MODEL_SELECT, f"{label} multi-model trigger after switch",
        min_width=140.0, max_width=180.0 if snapshot["vw"] <= 900 else 220.0,
    )


def _expected_quadrant_pixel(x: int, y: int, width: int, height: int) -> tuple[int, int, int, int]:
    half_x = width // 2
    half_y = height // 2
    if y < half_y:
        return (220, 60, 60, 255) if x < half_x else (60, 200, 90, 255)
    return (60, 110, 220, 255) if x < half_x else (240, 200, 60, 0)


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
    providers.create_minimax_provider(
        automation,
        "MiniMax 工作室",
        base_url=fake.base_url,
        api_key="inpaint-e2e-key",
        models=("MiniMax-H3-Image",),
    )
    edit_prompt = "Replace the painted top-right area with bright cyan"

    # 入口 1：画布右键菜单打开局部重绘，确认默认态与模型读数后 Escape 静默关闭
    dom.node_context(automation, source_id, "node-context-inpaint")
    _wait_inpaint_editor_ready(automation, 400, 300)
    assert "局部重绘" in dom.text_of(automation, ".image-editor-header")
    wait_for(
        automation,
        "const el=document.querySelector('[data-testid=image-inpaint-model-readout]');"
        "return Boolean(el&&el.textContent.includes('MiniMax-H3-Image'));",
        "inpaint model readout shows MiniMax-H3-Image",
    )
    _assert_inpaint_model_control_geometry(
        automation,
        INPAINT_MODEL_READOUT,
        "1280x860 single-model readout",
        max_width=220.0,
    )
    submit_disabled = automation.eval(
        "const btn=[...document.querySelectorAll('.image-editor-footer button')]"
        ".find(b=>b.textContent.trim()==='开始重绘');"
        "return btn ? btn.disabled : null;"
    )
    assert submit_disabled is True, f"empty mask and prompt must disable submit: {submit_disabled}"
    rd.press_keycode(KEY_ESC)
    dom.wait_selector(automation, "[data-testid=image-editor-stage]", "inpaint editor dismissed by Escape", absent=True)
    assert dom.count(automation, ".react-flow__node") == len(existing_entries)

    # 切换至「全部隐藏」连线模式，验证局部重绘建连触发只读成线回显并淡出收回
    _select_visibility(automation, rd, VIS_HIDDEN, "连线显示：全部隐藏")

    # 入口 2：共用大查看器（确认舞台右键菜单亦有「局部重绘」，再点击右上角圆形工具按钮打开且不叠弹窗）
    card_rect = dom.rect_of(automation, f'[data-id="{source_id}"] .node-main-card')
    dom.double_click(
        automation,
        f'[data-id="{source_id}"] .node-main-card',
        point=(card_rect["left"] + card_rect["width"] * 0.8, card_rect["top"] + card_rect["height"] * 0.2),
    )
    dom.wait_selector(automation, "[data-testid=media-viewer]", "viewer for inpaint entry", visible=True)
    dom.wait_selector(automation, "[data-testid=viewer-inpaint-button]", "viewer inpaint orb", visible=True)
    stage_rect = dom.rect_of(automation, "[data-testid=media-viewer-stage]")
    dom.context_menu(
        automation,
        "[data-testid=media-viewer-stage]",
        client_point=(stage_rect["left"] + stage_rect["width"] * 0.5, stage_rect["top"] + stage_rect["height"] * 0.5),
    )
    dom.wait_selector(automation, "[data-testid=viewer-stage-inpaint]", "viewer stage inpaint menu item", visible=True)
    rd.press_keycode(KEY_ESC)
    dom.wait_selector(automation, "[data-testid=viewer-stage-menu]", "viewer stage menu closed", absent=True)
    assert dom.exists(automation, "[data-testid=media-viewer]")

    rd.click_selector(automation, "[data-testid=viewer-inpaint-button]")
    dom.wait_selector(automation, "[data-testid=media-viewer]", "viewer closed before inpaint editor", absent=True)
    _wait_inpaint_editor_ready(automation, 400, 300)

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
        "const btn=[...document.querySelectorAll('.image-editor-top-toolbar button')]"
        ".find(b=>b.textContent.trim()==='清空选区');"
        "return Boolean(btn&&!btn.disabled);",
        "mask stroke enabled clear button",
    )

    # 输入修改提示词并截图留证，随后安装新边回显探针并提交
    dom.set_input(automation, "", edit_prompt, selector=".image-inpaint-prompt")
    wait_for(
        automation,
        "const btn=[...document.querySelectorAll('.image-editor-footer button')]"
        ".find(b=>b.textContent.trim()==='开始重绘');"
        "return Boolean(btn&&!btn.disabled);",
        "inpaint submit button enabled",
    )
    ctx.capture_scene(automation, "image-editing-03-inpaint-editor.png")

    _install_new_edge_probe(automation, source_id)
    _click_editor_button(automation, rd, "开始重绘")
    dom.wait_selector(automation, "[data-testid=image-editor-stage]", "inpaint editor closed after commit", absent=True)
    wait_for(
        automation,
        f"return document.querySelectorAll('.react-flow__node').length==={len(existing_entries) + 1}"
        "&&Boolean(document.querySelector('[data-testid=canvas-notice]'));",
        "inpainted node and notice rendered",
    )

    # 校验假供应商收到的 /v1/images/edits 请求及双图红罩对齐
    inpaint_req = fake.verify_inpaint_edit_request(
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

    # 校验零任务创建、源节点未锁定未改动、新节点落点无重叠与自动命名
    assert dom.mygo_call(automation, "Generation.ListProjectTasks", project_id) == []
    existing_ids = {str(entry["node"]["id"]) for entry in existing_entries}
    nodes_after = dom.mygo_call(automation, "Projects.GetCanvas", project_id)["nodes"]
    inpaint_entry = next(entry for entry in nodes_after if str(entry["node"]["id"]) not in existing_ids)
    inpaint_id = str(inpaint_entry["node"]["id"])
    inpaint_name = str(inpaint_entry["node"]["name"])
    assert inpaint_name == f"{source_name} 局部重绘", inpaint_name
    assert inpaint_entry["node"]["name_is_auto"] is True
    assert inpaint_entry["node"]["type_locked"] is True
    assert inpaint_entry["node"]["media"]["has_metadata"] is False
    assert inpaint_entry["node"]["media"]["has_derivation"] is True
    assert inpaint_entry["node"]["media"]["width"] == 400
    assert inpaint_entry["node"]["media"]["height"] == 300
    assert inpaint_entry["x"] >= source_entry["x"] + source_entry["width"] - 0.5
    for other in existing_entries:
        assert not _boxes_overlap(other, inpaint_entry), (other, inpaint_entry)

    # 校验「全部隐藏」模式下触发短暂只读成线回显并淡出收回
    probe = _wait_new_edge_probe_gone(automation, "hidden inpaint edge reveal retracted")
    assert probe["edgeId"] == f"{source_id}->{inpaint_id}", probe
    assert probe["fadingAt"] is not None and float(probe["fadingAt"]) > float(probe["seen"]), probe
    assert 950 <= float(probe["fadingAt"]) - float(probe["seen"]) <= 1850, probe
    assert 80 <= float(probe["gone"]) - float(probe["fadingAt"]) <= 600, probe
    wait_for(automation, "return document.querySelectorAll('.react-flow__edge').length===0;", "inpaint edge hidden again")

    # 校验底部轻提示可点击定位新节点且不弹开生成面板
    notice_text = dom.text_of(automation, "[data-testid=canvas-notice]")
    assert notice_text == f"已创建局部重绘节点「{inpaint_name}」", notice_text
    assert automation.eval("return document.querySelector('[data-testid=canvas-notice]')?.tagName;") == "BUTTON"
    assert not dom.exists(automation, "[data-testid=node-configuration-dock]")
    rd.click_selector(automation, f'[data-id="{source_id}"] .node-main-card')
    if dom.exists(automation, "[data-testid=node-configuration-dock]"):
        dom.close_config(automation)
    rd.click_selector(automation, "[data-testid=canvas-notice]")
    wait_for(
        automation,
        f"const sel=[...document.querySelectorAll('.react-flow__node.selected')].map(n=>n.dataset.id);"
        f"return sel.length===1&&sel[0]==={json.dumps(inpaint_id)};",
        "clicking inpaint notice selects new node",
    )
    assert not dom.exists(automation, "[data-testid=node-configuration-dock]")

    # 校验原节点与磁盘原图零变动
    source_after = dom.get_node(automation, source_id)
    for key in ("current_asset_id", "selected_version_id", "version_count", "node_references"):
        assert source_after[key] == source_before[key], (key, source_before[key], source_after[key])
    assert source_after.get("task_locked") is not True
    source_asset = dom.mygo_call(automation, "Assets.GetAsset", source_asset_id)
    assert sha256_hex(media_root / source_asset["relative_path"]) == source_sha

    # 直接从磁盘解码新建无损 PNG 文件，逐像素校验未涂抹区 100% 位级锁死、透明象限 alpha==0、涂抹区已更新
    inpaint_asset_id = str(inpaint_entry["node"]["current_asset_id"])
    inpaint_asset = dom.mygo_call(automation, "Assets.GetAsset", inpaint_asset_id)
    assert inpaint_asset["mime_type"] == "image/png", inpaint_asset
    assert str(inpaint_asset["name"]).endswith("-inpaint.png"), inpaint_asset
    inpaint_file = media_root / inpaint_asset["relative_path"]
    pw, ph, color_type = _read_png_header(inpaint_file)
    assert (pw, ph, color_type) == (400, 300, 6), (pw, ph, color_type)

    inpaint_deriv = dom.mygo_call(automation, "Assets.GetAssetDerivation", inpaint_asset_id)
    assert inpaint_deriv["operation"] == "image_inpaint", inpaint_deriv
    params = json.loads(inpaint_deriv["params_json"])
    assert params["prompt"] == edit_prompt, params
    assert params["model_id"] == "MiniMax-H3-Image", params
    assert params["model_display_name"] == "MiniMax-H3-Image", params
    assert params["provider_name"] == "MiniMax 工作室", params
    assert params["resolution"] == "1K", params
    mb = params["mask_bounds"]
    mx0, my0, mw, mh = int(mb["x"]), int(mb["y"]), int(mb["width"]), int(mb["height"])
    mx1, my1 = mx0 + mw, my0 + mh
    assert 200 <= mx0 < mx1 <= 400 and 0 <= my0 < my1 < 150, mb
    assert 0.0 < float(params["mask_coverage"]) <= 1.0, params

    decoded_w, decoded_h, rgba = decode_png_rgba(inpaint_file.read_bytes())
    assert (decoded_w, decoded_h) == (400, 300)
    req_images = inpaint_req["payload"]["images"]
    orig_w, orig_h, orig_rgba = decode_png_rgba(base64.b64decode(req_images[0]["image_url"].split(",", 1)[1]))
    guide_w, guide_h, guide_rgba = decode_png_rgba(base64.b64decode(req_images[1]["image_url"].split(",", 1)[1]))
    assert (orig_w, orig_h) == (decoded_w, decoded_h) and (guide_w, guide_h) == (decoded_w, decoded_h)

    unmasked_opaque_checked = 0
    transparent_checked = 0
    bbox_unmasked_checked = 0
    for y in range(decoded_h):
        row_base = y * decoded_w * 4
        for x in range(decoded_w):
            off = row_base + x * 4
            if guide_rgba[off : off + 4] != orig_rgba[off : off + 4]:
                continue
            got = (rgba[off], rgba[off + 1], rgba[off + 2], rgba[off + 3])
            want = _expected_quadrant_pixel(x, y, decoded_w, decoded_h)
            if want[3] == 0:
                assert got[3] == 0, f"unmasked transparent pixel drifted at ({x},{y}): {got}"
                transparent_checked += 1
            else:
                assert got == want, f"unmasked opaque pixel drifted at ({x},{y}): got {got}, want {want}"
                unmasked_opaque_checked += 1
            if mx0 <= x < mx1 and my0 <= y < my1:
                bbox_unmasked_checked += 1
    assert unmasked_opaque_checked > 80_000 and transparent_checked == 200 * 150 and bbox_unmasked_checked > 0, (
        unmasked_opaque_checked,
        transparent_checked,
        bbox_unmasked_checked,
    )
    updated_core_pixels = 0
    for y in range(72, 79):
        for x in range(270, 331):
            off = (y * decoded_w + x) * 4
            got = (rgba[off], rgba[off + 1], rgba[off + 2], rgba[off + 3])
            assert got == (*edited_rgb, 255), f"painted core pixel not updated at ({x},{y}): {got}"
            updated_core_pixels += 1
    assert updated_core_pixels > 0

    # 验证新建重绘节点右键无「保存提示词」、有「来源信息」且大查看器准确呈现用户提示词、冻结模型展示名、区域与原图来源
    dom.context_menu(automation, f'[data-id="{inpaint_id}"] .node-main-card')
    dom.wait_selector(automation, "[data-testid=node-context-menu]", "inpaint node context menu", visible=True)
    assert not dom.exists(automation, "[data-testid=node-context-save-prompt]")
    assert dom.text_of(automation, "[data-testid=node-context-metadata]") == "来源信息"
    dom.click(automation, "[data-testid=node-context-metadata]")
    dom.wait_selector(automation, "[data-testid=viewer-metadata-panel]", "inpaint source info drawer", visible=True)
    wait_for(
        automation,
        "const img=document.querySelector('[data-testid=metadata-input-0] img');"
        "return Boolean(img&&img.complete&&img.naturalWidth>0);",
        "inpaint source thumbnail loaded in drawer",
    )
    drawer_check = automation.eval(
        "const panel=document.querySelector('[data-testid=viewer-metadata-panel]');"
        "const title=panel.querySelector('header span').getBoundingClientRect();"
        "const tools=document.querySelector('.viewer-stage-chrome').getBoundingClientRect();"
        "const overlap=Math.min(title.right,tools.right)-Math.max(title.left,tools.left);"
        "return {aria:panel.getAttribute('aria-label'),"
        "op:document.querySelector('[data-testid=viewer-derivation-operation]')?.textContent?.trim()??'',"
        "prompt:document.querySelector('[data-testid=viewer-derivation-prompt]')?.textContent?.trim()??'',"
        "caption:panel.querySelector('table caption')?.textContent?.trim()??'',"
        "text:panel.textContent??'',"
        "hasApply:Boolean(document.querySelector('[data-testid=viewer-apply-config]')),"
        "hasModel:Boolean(document.querySelector('[data-testid=viewer-metadata-model]')),"
        "hasCopyPrompt:Boolean(document.querySelector('[data-testid=viewer-copy-prompt]')),"
        "titleOverlap:overlap};"
    )
    assert drawer_check["aria"] == "来源信息", drawer_check
    assert "局部重绘" in drawer_check["op"], drawer_check
    assert drawer_check["prompt"] == edit_prompt, drawer_check
    assert "You are given two aligned images" not in drawer_check["text"], drawer_check
    assert drawer_check["caption"] == "重绘参数", drawer_check
    assert "生成参数" not in drawer_check["text"], drawer_check
    assert "MiniMax-H3-Image · MiniMax 工作室" in drawer_check["text"], drawer_check
    assert "400×300" in drawer_check["text"], drawer_check
    assert f"X {mx0}, Y {my0} · {mw}×{mh}" in drawer_check["text"], drawer_check
    assert not drawer_check["hasApply"] and not drawer_check["hasModel"] and not drawer_check["hasCopyPrompt"], drawer_check
    assert drawer_check["titleOverlap"] <= 0.5, drawer_check
    ctx.capture_scene(automation, "image-editing-04-inpaint-source-info.png")
    dom.close_viewer(automation)

    # 校验单步 Ctrl+Z / Ctrl+Shift+Z 双向撤销重做原子删除并精确复活重绘节点与引用连线
    inpaint_refs_before = dom.get_node(automation, inpaint_id)["node_references"]
    inpaint_slot_before = dom.get_config(automation, inpaint_id)["references"][0]["id"]
    assert len(inpaint_refs_before) == 1 and inpaint_refs_before[0]["source_node_id"] == source_id, inpaint_refs_before
    inpaint_deriv_rows = db.query_readonly(
        db_path, "SELECT operation FROM asset_derivations WHERE asset_id=?", (inpaint_asset_id,)
    )
    assert len(inpaint_deriv_rows) == 1 and inpaint_deriv_rows[0]["operation"] == "image_inpaint"

    _ensure_focus(automation, rd)
    rd.press_keycode(KEY_Z, ctrl=True)
    wait_for(
        automation,
        f"return !document.querySelector('[data-id=\"{inpaint_id}\"]')&&document.querySelectorAll('.react-flow__node').length==={len(existing_entries)};",
        "undo removes inpaint node and edge",
    )
    assert dom.mygo_call(automation, "Nodes.GetNode", source_id)["current_asset_id"] == source_asset_id
    assert sha256_hex(media_root / source_asset["relative_path"]) == source_sha

    rd.press_keycode(KEY_Z, ctrl=True, shift=True)
    wait_for(
        automation,
        f"return Boolean(document.querySelector('[data-id=\"{inpaint_id}\"]'))&&document.querySelectorAll('.react-flow__node').length==={len(existing_entries) + 1};",
        "redo restores inpaint node and edge",
    )
    restored_entry = next(
        entry for entry in dom.mygo_call(automation, "Projects.GetCanvas", project_id)["nodes"] if entry["node"]["id"] == inpaint_id
    )
    assert restored_entry["x"] == inpaint_entry["x"] and restored_entry["y"] == inpaint_entry["y"]
    assert restored_entry["node"]["name"] == inpaint_name
    assert restored_entry["node"]["current_asset_id"] == inpaint_asset_id
    assert dom.get_node(automation, inpaint_id)["node_references"] == inpaint_refs_before
    assert dom.get_config(automation, inpaint_id)["references"][0]["id"] == inpaint_slot_before
    assert sha256_hex(media_root / source_asset["relative_path"]) == source_sha

    # 多模型长名称选择器实机几何守卫：追加第二兼容供应商后重开局部重绘，校验触发器零溢出/零重叠与弹出菜单
    providers.create_minimax_provider(
        automation,
        "MiniMax 备用线路",
        base_url=fake.base_url,
        api_key="inpaint-e2e-key",
        models=("MiniMax-H3-Image",),
    )
    wait_for(
        automation,
        "return (await window.mygo.call('Generation.ListImageInpaintModels')).models.length===2;",
        "two compatible inpaint models registered",
    )
    dom.node_context(automation, source_id, "node-context-inpaint")
    _wait_inpaint_editor_ready(automation, 400, 300)
    dom.wait_selector(automation, INPAINT_MODEL_SELECT, "1280x860 multi-model selector", visible=True)
    wait_for(
        automation,
        "const el=document.querySelector('[data-testid=image-inpaint-model-select]');"
        "return Boolean(el&&el.textContent.includes('MiniMax 工作室'));",
        "1280x860 multi-model selector shows MiniMax 工作室",
    )
    _assert_inpaint_model_control_geometry(
        automation,
        INPAINT_MODEL_SELECT,
        "1280x860 multi-model trigger",
        min_width=140.0,
        max_width=220.0,
    )
    _assert_inpaint_model_selector_popup(automation, rd, INPAINT_MODEL_LABELS, label="1280x860")
    rd.press_keycode(KEY_ESC)
    dom.wait_selector(
        automation,
        "[data-testid=image-editor-stage]",
        "1280x860 multi-model inpaint editor dismissed",
        absent=True,
    )


def _run_image_editing_flow(
    automation: Automation,
    env: dict[str, str],
    ctx: SuiteContext,
    temp_path: Path,
    db_path: Path,
    pid: int,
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
        _ensure_focus(automation, rd)

        # 入口 1：画布右键菜单打开图片编辑视口，验证初始焦点与 Space 拖拽平移，再按 Escape 静默退出
        dom.node_context(automation, source_id, "node-context-crop")
        _wait_editor_ready(automation, 400, 300)
        assert _read_crop_dimensions(automation) == (400, 300)
        assert "裁剪图片" in dom.text_of(automation, ".image-editor-header")
        wait_for(
            automation,
            "return document.activeElement===document.querySelector('[data-testid=image-editor-stage]');",
            "initial focus lands on editor stage",
        )
        rd.press_keycode(KEY_SPACE)
        time.sleep(0.1)
        assert dom.exists(automation, "[data-testid=image-editor-stage]"), "Space closed editor"
        dx1, dy1 = _verify_space_pan(automation, rd, "initial open")
        assert dx1 > 40.0 and dy1 > 25.0, (dx1, dy1)

        zoom_before = dom.text_of(automation, "[data-testid=image-editor-zoom]")
        rd.click_selector(automation, '.image-editor-footer button[aria-label="放大"]')
        wait_for(
            automation,
            f"return document.querySelector('[data-testid=image-editor-zoom]')?.textContent?.trim()!=={json.dumps(zoom_before)};",
            "zoom increased after toolbar click",
        )
        zoom_after_click = dom.text_of(automation, "[data-testid=image-editor-zoom]")
        wait_for(
            automation,
            "return document.activeElement===document.querySelector('[data-testid=image-editor-stage]');",
            "focus returned to stage after toolbar click",
        )
        dx2, dy2 = _verify_space_pan(automation, rd, "after zoom-in click")
        assert dx2 > 40.0 and dy2 > 25.0, (dx2, dy2)
        assert dom.text_of(automation, "[data-testid=image-editor-zoom]") == zoom_after_click

        rd.press_keycode(KEY_ESC)
        dom.wait_selector(automation, "[data-testid=image-editor-stage]", "editor dismissed by Escape", absent=True)
        assert dom.count(automation, ".react-flow__node") == 1

        # 切换至「全部隐藏」连线模式，以便验收裁剪自动建连触发只读成线回显并淡出
        _select_visibility(automation, rd, VIS_HIDDEN, "连线显示：全部隐藏")

        # 入口 2：共用大查看器（确认舞台右键菜单亦有「裁剪」，再点右上角圆形工具按钮打开且不叠弹窗）
        card_rect = dom.rect_of(automation, f'[data-id="{source_id}"] .node-main-card')
        dom.double_click(
            automation,
            f'[data-id="{source_id}"] .node-main-card',
            point=(card_rect["left"] + card_rect["width"] * 0.8, card_rect["top"] + card_rect["height"] * 0.2),
        )
        dom.wait_selector(automation, "[data-testid=media-viewer]", "source media viewer", visible=True)
        dom.wait_selector(automation, "[data-testid=viewer-crop-button]", "viewer crop orb", visible=True)
        stage_rect = dom.rect_of(automation, "[data-testid=media-viewer-stage]")
        dom.context_menu(
            automation,
            "[data-testid=media-viewer-stage]",
            client_point=(stage_rect["left"] + stage_rect["width"] * 0.5, stage_rect["top"] + stage_rect["height"] * 0.5),
        )
        dom.wait_selector(automation, "[data-testid=viewer-stage-crop]", "viewer stage crop menu item", visible=True)
        rd.press_keycode(KEY_ESC)
        dom.wait_selector(automation, "[data-testid=viewer-stage-menu]", "viewer stage menu closed", absent=True)
        assert dom.exists(automation, "[data-testid=media-viewer]")

        rd.click_selector(automation, "[data-testid=viewer-crop-button]")
        dom.wait_selector(automation, "[data-testid=media-viewer]", "viewer closed before editor", absent=True)
        _wait_editor_ready(automation, 400, 300)

        # 切换 1:1 预设（400×300 -> 300×300），再通过真实虚拟指针拖动右下角手柄等比缩小
        _click_editor_button(automation, rd, "1:1")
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

        # 确认裁剪前安装新边回显探针，确认后同步落盘不进入右上角任务列表
        _install_new_edge_probe(automation, source_id)
        _click_editor_button(automation, rd, "确认裁剪")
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

        assert dom.mygo_call(automation, "Generation.ListProjectTasks", project_id) == []
        assert crop1_name == f"{source_name} 裁剪", crop1_name
        assert crop1_entry["node"]["name_is_auto"] is True
        assert crop1_entry["node"]["type_locked"] is True
        assert crop1_entry["node"]["media"]["has_metadata"] is False
        assert crop1_entry["node"]["media"]["has_derivation"] is True
        assert crop1_entry["node"]["media"]["width"] == crop_w
        assert crop1_entry["node"]["media"]["height"] == crop_h
        assert crop1_entry["x"] >= source_entry["x"] + source_entry["width"] - 0.5
        assert not _boxes_overlap(source_entry, crop1_entry), (source_entry, crop1_entry)

        # 验证单选新节点、不弹开生成面板、展示可点击底部轻提示
        wait_for(
            automation,
            f"const sel=[...document.querySelectorAll('.react-flow__node.selected')].map(n=>n.dataset.id);"
            f"return sel.length===1&&sel[0]==={json.dumps(crop1_id)};",
            "new cropped node single-selected",
        )
        assert not dom.exists(automation, "[data-testid=node-configuration-dock]")
        notice = dom.text_of(automation, "[data-testid=canvas-notice]")
        assert notice == f"已创建裁剪节点「{crop1_name}」", notice

        # 验证「全部隐藏」模式下触发了只读成线回显并淡出收回
        probe = _wait_new_edge_probe_gone(automation, "hidden crop edge reveal retracted")
        assert probe["edgeId"] == f"{source_id}->{crop1_id}", probe
        assert probe["fadingAt"] is not None and float(probe["fadingAt"]) > float(probe["seen"]), probe
        assert 950 <= float(probe["fadingAt"]) - float(probe["seen"]) <= 1850, probe
        assert 80 <= float(probe["gone"]) - float(probe["fadingAt"]) <= 600, probe
        wait_for(automation, "return document.querySelectorAll('.react-flow__edge').length===0;", "hidden again after reveal")

        # 验证原节点与原文件字节完全未修改，新裁剪文件保留透明通道且像素尺寸正确
        source_after = dom.get_node(automation, source_id)
        for key in ("current_asset_id", "selected_version_id", "version_count", "node_references"):
            assert source_after[key] == source_before[key], (key, source_before[key], source_after[key])
        source_asset = dom.mygo_call(automation, "Assets.GetAsset", source_asset_id)
        crop1_asset = dom.mygo_call(automation, "Assets.GetAsset", crop1_entry["node"]["current_asset_id"])
        assert sha256_hex(media_root / source_asset["relative_path"]) == source_sha
        pw, ph, _color_type = _read_png_header(media_root / crop1_asset["relative_path"])
        assert (pw, ph) == (crop_w, crop_h), (pw, ph, crop_w, crop_h)
        crop1_deriv = dom.mygo_call(automation, "Assets.GetAssetDerivation", crop1_entry["node"]["current_asset_id"])
        crop1_params = json.loads(crop1_deriv["params_json"])
        crop1_x, crop1_y = int(crop1_params["x"]), int(crop1_params["y"])
        assert (int(crop1_params["width"]), int(crop1_params["height"])) == (crop_w, crop_h), crop1_params
        assert crop1_x < 200 and crop1_y < 150, crop1_params
        assert crop1_x + crop_w - 3 >= 200 and crop1_y + crop_h - 3 >= 150, crop1_params
        # 在页面 CORS 上下文读取裁剪图四个象限的真实 RGB 与透明通道像素，确保绝不会让全透明空白 PNG 通过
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

        # 切换至「仅当前节点」，单选的新裁剪节点连线立即以正常可交互边可见
        _select_visibility(automation, rd, VIS_FOCUSED, "连线显示：仅当前节点")
        wait_for(
            automation,
            f"const e=document.querySelector('.react-flow__edge[data-id=\"{source_id}->{crop1_id}\"]');"
            "return Boolean(e&&!e.classList.contains('is-connection-feedback')&&!e.classList.contains('is-recently-created'));",
            "focused mode shows normal crop edge",
        )

        # 验证裁剪图右键无「保存提示词」、有「来源信息」且大查看器正确展示来源抽屉且标题不与右上工具键重叠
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
        assert "400×300" in drawer_check["text"], drawer_check
        assert "1:1" in drawer_check["text"], drawer_check
        assert not drawer_check["hasApply"] and not drawer_check["hasModel"] and not drawer_check["hasCopyPrompt"], drawer_check
        assert drawer_check["titleOverlap"] <= 0.5, drawer_check
        ctx.capture_scene(automation, "image-editing-02-source-info.png")
        dom.close_viewer(automation)

        # 再次裁剪源节点：验证无重叠错开布局与 16:9 预设，随后验证单步 Ctrl+Z / Ctrl+Shift+Z 双向撤销重做
        dom.node_context(automation, source_id, "node-context-crop")
        _wait_editor_ready(automation, 400, 300)
        _click_editor_button(automation, rd, "16:9")
        wait_for(
            automation,
            "return document.querySelector('[data-testid=image-crop-dimensions]')?.textContent?.trim()==='400 × 225';",
            "16:9 preset applied",
        )
        _click_editor_button(automation, rd, "确认裁剪")
        dom.wait_selector(automation, "[data-testid=image-editor-stage]", "second editor closed", absent=True)
        wait_for(
            automation,
            "return document.querySelectorAll('.react-flow__node').length===3;",
            "second crop node created",
        )
        nodes_after_second = dom.mygo_call(automation, "Projects.GetCanvas", project_id)["nodes"]
        crop2_entry = next(entry for entry in nodes_after_second if entry["node"]["id"] not in (source_id, crop1_id))
        crop2_id = str(crop2_entry["node"]["id"])
        assert not _boxes_overlap(source_entry, crop2_entry), (source_entry, crop2_entry)
        assert not _boxes_overlap(crop1_entry, crop2_entry), (crop1_entry, crop2_entry)
        crop2_refs_before = dom.get_node(automation, crop2_id)["node_references"]
        crop2_slot_before = dom.get_config(automation, crop2_id)["references"][0]["id"]
        crop2_deriv_before = db.query_readonly(
            db_path, "SELECT operation, params_json FROM asset_derivations WHERE asset_id=?", (crop2_entry["node"]["current_asset_id"],)
        )
        assert len(crop2_deriv_before) == 1 and crop2_deriv_before[0]["operation"] == "image_crop"

        # 撤销第二步裁剪（原节点与第一步裁剪节点不受影响）
        _ensure_focus(automation, rd)
        rd.press_keycode(KEY_Z, ctrl=True)
        wait_for(
            automation,
            f"return !document.querySelector('[data-id=\"{crop2_id}\"]')&&document.querySelectorAll('.react-flow__node').length===2;",
            "undo removes second crop node",
        )
        assert dom.mygo_call(automation, "Nodes.GetNode", crop1_id)["current_asset_id"] == crop1_entry["node"]["current_asset_id"]
        assert dom.mygo_call(automation, "Nodes.GetNode", source_id)["current_asset_id"] == source_asset_id

        # 重做第二步裁剪（原 ID、坐标、名称、内容、连线与 SlotID 精确复活）
        rd.press_keycode(KEY_Z, ctrl=True, shift=True)
        wait_for(
            automation,
            f"return Boolean(document.querySelector('[data-id=\"{crop2_id}\"]'))&&document.querySelectorAll('.react-flow__node').length===3;",
            "redo restores second crop node",
        )
        crop2_restored_entry = next(
            entry for entry in dom.mygo_call(automation, "Projects.GetCanvas", project_id)["nodes"] if entry["node"]["id"] == crop2_id
        )
        assert crop2_restored_entry["x"] == crop2_entry["x"] and crop2_restored_entry["y"] == crop2_entry["y"]
        assert crop2_restored_entry["node"]["name"] == crop2_entry["node"]["name"]
        assert crop2_restored_entry["node"]["current_asset_id"] == crop2_entry["node"]["current_asset_id"]
        assert dom.get_node(automation, crop2_id)["node_references"] == crop2_refs_before
        assert dom.get_config(automation, crop2_id)["references"][0]["id"] == crop2_slot_before

        run_image_annotate_flow(
            automation,
            rd,
            ctx,
            temp_path,
            db_path,
            pid,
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
            temp_path,
            db_path,
            pid,
            project_id,
            source_id,
            source_asset_id,
            src_file,
            source_sha,
            source_name,
            media_root,
            fake,
            provider_id,
        )

        # 清理视角供应商，使局部重绘的单模型读数与多模型选择器断言从零兼容模型开始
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

def _run_inpaint_model_selector_narrow_flow(
    automation: Automation,
    env: dict[str, str],
    temp_path: Path,
    fake: FakeProviderServer,
) -> None:
    dom.create_project(automation, f"Inpaint Models E2E {time.strftime('%H%M%S')}")
    dom.wait_selector(automation, "[data-testid=toolbar-add]", "narrow canvas toolbar ready")
    src_file = temp_path / "inpaint-models-source.png"
    src_file.write_bytes(make_png(240, 160, (60, 190, 95)))
    source_id = dom.add_node_at(automation, "image", 180, 220)
    dom.import_node_media(automation, source_id, src_file)
    wait_for(automation, f"const img=document.querySelector('[data-id=\"{source_id}\"] img');return Boolean(img&&img.complete&&img.naturalWidth===240&&img.naturalHeight===160);", "narrow inpaint source image cached")
    providers.create_minimax_provider(
        automation, "MiniMax 工作室", base_url=fake.base_url, api_key="inpaint-e2e-key", models=("MiniMax-H3-Image",),
    )
    with RemoteDesktopSession(env) as rd:
        _ensure_focus(automation, rd)

        dom.node_context(automation, source_id, "node-context-inpaint")
        _wait_inpaint_editor_ready(automation, 240, 160)
        wait_for(automation, "const el=document.querySelector('[data-testid=image-inpaint-model-readout]');return Boolean(el&&el.textContent.includes('MiniMax 工作室'));", "860x560 single-model readout shows MiniMax 工作室")
        _assert_inpaint_model_control_geometry(
            automation, INPAINT_MODEL_READOUT, "860x560 single-model readout", max_width=180.0, expect_truncated=True,
        )
        rd.press_keycode(KEY_ESC)
        dom.wait_selector(automation, "[data-testid=image-editor-stage]", "860x560 single-model editor dismissed", absent=True)

        providers.create_minimax_provider(
            automation, "MiniMax 备用线路", base_url=fake.base_url, api_key="inpaint-e2e-key", models=("MiniMax-H3-Image",),
        )
        wait_for(automation, "return (await window.mygo.call('Generation.ListImageInpaintModels')).models.length===2;", "860x560 two compatible inpaint models registered")
        dom.node_context(automation, source_id, "node-context-inpaint")
        _wait_inpaint_editor_ready(automation, 240, 160)
        dom.wait_selector(automation, INPAINT_MODEL_SELECT, "860x560 multi-model selector", visible=True)
        wait_for(automation, "const el=document.querySelector('[data-testid=image-inpaint-model-select]');return Boolean(el&&el.textContent.includes('MiniMax 工作室'));", "860x560 multi-model selector shows MiniMax 工作室")
        _assert_inpaint_model_control_geometry(
            automation, INPAINT_MODEL_SELECT, "860x560 multi-model trigger",
            min_width=140.0, max_width=180.0, expect_truncated=True,
        )
        _assert_inpaint_model_selector_popup(automation, rd, INPAINT_MODEL_LABELS, label="860x560")
        rd.press_keycode(KEY_ESC)
        dom.wait_selector(automation, "[data-testid=image-editor-stage]", "860x560 multi-model editor dismissed", absent=True)
        dom.flush_pending(automation)
        automation.menu("文件", "退出 Kurobako")



def _run_isolated(
    ctx: SuiteContext,
    prefix: str,
    content_size: str,
    log_name: str,
    extra: dict[str, str],
    flow: Callable[[Automation, dict[str, str], Path, int], None],
) -> None:
    with ctx.make_temp_dir(prefix=prefix) as temp:
        temp_path = Path(temp)
        socket_path = temp_path / "automation.sock"
        env = make_app_env(os.environ.copy(), temp_path / "config", temp_path / "data", socket_path, extra=extra)
        with isolated_desktop(temp_path, env, content_size=content_size):
            launch_and_run(ctx.app, env, socket_path, temp_path / log_name, lambda automation, _w, pid: flow(automation, env, temp_path, pid))


def run(ctx: SuiteContext) -> None:
    """运行域 10 桌面无头验收（图片裁剪、画笔蒙版局部重绘、图片涂鸦批注、3D 视角与 860×560 窄视口全链路）"""
    with FakeProviderServer() as fake:
        def _angle_narrow(automation: Automation, env: dict[str, str], temp_path: Path, _pid: int) -> None:
            dom.wait_selector(automation, "[data-testid=project-list]", "narrow en project list", timeout=15.0)
            with RemoteDesktopSession(env) as rd:
                run_image_angle_narrow_i18n_flow(automation, rd, ctx, temp_path, temp_path / "config" / "Kurobako" / "media", fake)

        _run_isolated(
            ctx, "kb-image-edit-", "1280x860", "image-editing.log", ctx.extra_env,
            lambda automation, env, temp_path, pid: _run_image_editing_flow(
                automation, env, ctx, temp_path, db.database_path_for_pid(pid), pid, fake
            ),
        )
        fake.image_edit_output = None
        _run_isolated(
            ctx, "kb-image-angle-en-", "860x560", "image-angle-narrow.log", {**ctx.extra_env, "MYGO_LOCALE": "en"},
            _angle_narrow,
        )
        _run_isolated(
            ctx, "kb-image-edit-860-", "860x560", "image-editing-narrow.log", ctx.extra_env,
            lambda automation, env, temp_path, _pid: _run_inpaint_model_selector_narrow_flow(automation, env, temp_path, fake),
        )
