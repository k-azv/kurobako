"""图片涂鸦批注核心桌面 E2E 流程（真实 WebKitGTK SVG->Canvas 烧录、中文字体与 Alpha 保留）"""

from __future__ import annotations

import json
from pathlib import Path
import time

from e2e import db, dom
from e2e.harness import Automation, SuiteContext, wait_for
from e2e.i18n_checks import assert_layout_clean
from e2e.image_editor_helpers import (
    boxes_overlap,
    click_editor_footer_button,
    ensure_focus,
    wait_editor_ready,
)
from e2e.media_fixtures import sha256_hex
from e2e.remote_desktop import (
    BTN_LEFT,
    KEY_ENTER,
    KEY_T,
    RemoteDesktopSession,
    read_png_rgba,
)


def _count_changed_pixels(
    before: bytes,
    after: bytes,
    width: int,
    height: int,
    x0: int,
    y0: int,
    x1: int,
    y1: int,
    *,
    threshold: int = 24,
) -> int:
    cx0 = max(0, min(width - 1, x0))
    cy0 = max(0, min(height - 1, y0))
    cx1 = max(cx0 + 1, min(width, x1))
    cy1 = max(cy0 + 1, min(height, y1))
    changed = 0
    for y in range(cy0, cy1):
        row_base = y * width * 4
        for x in range(cx0, cx1):
            idx = row_base + x * 4
            if (
                abs(after[idx] - before[idx]) >= threshold
                or abs(after[idx + 1] - before[idx + 1]) >= threshold
                or abs(after[idx + 2] - before[idx + 2]) >= threshold
                or abs(after[idx + 3] - before[idx + 3]) >= threshold
            ):
                changed += 1
    return changed


def _image_to_client(svg_rect: dict[str, float], img_w: int, img_h: int, ix: float, iy: float) -> tuple[float, float]:
    return (
        svg_rect["left"] + (ix / img_w) * svg_rect["width"],
        svg_rect["top"] + (iy / img_h) * svg_rect["height"],
    )


def _draw_tool_stroke(
    automation: Automation,
    rd: RemoteDesktopSession,
    svg_rect: dict[str, float],
    points: list[tuple[float, float]],
    *,
    img_w: int = 400,
    img_h: int = 300,
) -> None:
    start = _image_to_client(svg_rect, img_w, img_h, points[0][0], points[0][1])
    rd.move_pointer(automation, start[0], start[1])
    rd.pointer_down(BTN_LEFT)
    try:
        for i in range(len(points) - 1):
            p0, p1 = points[i], points[i + 1]
            for step in range(1, 5):
                frac = step / 4
                cx, cy = _image_to_client(
                    svg_rect,
                    img_w,
                    img_h,
                    p0[0] + (p1[0] - p0[0]) * frac,
                    p0[1] + (p1[1] - p0[1]) * frac,
                )
                rd.move_pointer(automation, cx, cy)
                time.sleep(0.015)  # allow-sleep: brush stroke step pacing
        time.sleep(0.05)  # allow-sleep: brush stroke end settle before pointer_up
    finally:
        rd.pointer_up(BTN_LEFT)


def run_image_annotate_flow(
    automation: Automation,
    rd: RemoteDesktopSession,
    ctx: SuiteContext,
    _temp_path: Path,
    db_path: Path,
    project_id: str,
    source_id: str,
    source_asset_id: str,
    source_file: Path,
    source_sha: str,
    source_name: str,
    media_root: Path,
) -> None:
    """验收批注主路径：1 笔涂鸦 + 1 段中文多行文字烧录、Alpha 保留与 asset_derivations 落盘"""
    ensure_focus(automation, rd)
    source_before = dom.get_node(automation, source_id)
    before_nodes = dom.mygo_call(automation, "Projects.GetCanvas", project_id)["nodes"]
    before_node_count = len(before_nodes)
    source_entry = next(entry for entry in before_nodes if entry["node"]["id"] == source_id)

    dom.click_node_action_edit(automation, source_id, "annotate")
    wait_editor_ready(automation, 400, 300, "[data-testid=image-annotate-svg]", "annotate editor")
    assert "批注图片" in dom.text_of(automation, ".image-editor-header")

    svg_rect = dom.rect_of(automation, "[data-testid=image-annotate-svg]")
    # 默认画笔为红色，与四象限源图左上红色象限同色；切白色确保烧录像素差异可观察
    white_swatch = '.ink-color-swatch[data-ink-color="white"]'
    rd.click_selector(automation, white_swatch)
    wait_for(
        automation,
        f"return document.querySelector({json.dumps(white_swatch)})?.getAttribute('aria-checked')==='true';",
        "annotate color white",
    )
    _draw_tool_stroke(automation, rd, svg_rect, [(30, 32), (92, 82), (160, 42)])
    wait_for(automation, "return document.querySelectorAll('[data-annotation-id]').length===1;", "brush count 1")

    rd.press_keycode(KEY_T)
    wait_for(
        automation,
        "return document.querySelector('[data-testid=image-annotate-svg]')?.dataset.tool==='text';",
        "annotate tool text",
    )
    text_client = _image_to_client(svg_rect, 400, 300, 112, 116)
    rd.click_point(automation, text_client[0], text_client[1])
    dom.wait_selector(automation, "[data-testid=image-annotate-text-input]", "inline text editor", visible=True)
    chinese_text = "第一行批注\n第二行修改"
    entered = automation.eval(
        "const ta=document.querySelector('[data-testid=image-annotate-text-input]');"
        "ta.focus();"
        "ta.dispatchEvent(new CompositionEvent('compositionstart',{bubbles:true}));"
        f"document.execCommand('insertText',false,{json.dumps(chinese_text)});"
        f"if(ta.value!=={json.dumps(chinese_text)}){{"
        "const setter=Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype,'value').set;"
        f"setter.call(ta,{json.dumps(chinese_text)});"
        "ta.dispatchEvent(new Event('input',{bubbles:true}));}"
        f"ta.dispatchEvent(new CompositionEvent('compositionend',{{bubbles:true,data:{json.dumps(chinese_text)}}}));"
        "return ta.value;"
    )
    assert entered == chinese_text, repr(entered)
    rd.press_keycode(KEY_ENTER, ctrl=True)
    dom.wait_selector(automation, "[data-testid=image-annotate-text-input]", "inline text settled", absent=True)
    wait_for(automation, "return document.querySelectorAll('[data-annotation-id]').length===2;", "two SVG annotations committed")

    text_lines = automation.eval(
        "return [...document.querySelectorAll('[data-testid=image-annotate-svg] text')].map(el=>el.textContent);"
    )
    assert text_lines == ["第一行批注", "第二行修改"], text_lines
    ann_bboxes = automation.eval(
        "return [...document.querySelectorAll('[data-annotation-id]')].map(el=>{"
        "const b=el.getBBox();"
        "return {id:el.getAttribute('data-annotation-id'),x:b.x,y:b.y,w:b.width,h:b.height};"
        "});"
    )
    assert len(ann_bboxes) == 2, ann_bboxes
    assert_layout_clean(automation, "annotate editor 1280x860")
    ctx.capture_scene(automation, "image-editing-03-annotate-editor.png")

    click_editor_footer_button(automation, rd, "保存")
    dom.wait_selector(automation, "[data-testid=image-editor-stage]", "annotate editor closed after confirm", absent=True)
    wait_for(
        automation,
        f"return document.querySelectorAll('.react-flow__node').length==={before_node_count + 1}"
        "&&Boolean(document.querySelector('[data-testid=canvas-notice]'));",
        "annotated node and notice rendered",
    )

    nodes_after = dom.mygo_call(automation, "Projects.GetCanvas", project_id)["nodes"]
    assert len(nodes_after) == before_node_count + 1, nodes_after
    before_ids = {entry["node"]["id"] for entry in before_nodes}
    ann_entry = next(entry for entry in nodes_after if entry["node"]["id"] not in before_ids)
    ann_id = str(ann_entry["node"]["id"])
    ann_name = str(ann_entry["node"]["name"])

    assert dom.mygo_call(automation, "Generation.GetProjectTasksSnapshot", project_id, 50)["list_tasks"] == []
    assert ann_name == f"{source_name} · 批注", ann_name
    assert ann_entry["node"]["name_is_auto"] is True
    assert ann_entry["node"]["type_locked"] is True
    assert ann_entry["node"]["media"]["has_derivation"] is True
    assert (ann_entry["node"]["media"]["width"], ann_entry["node"]["media"]["height"]) == (400, 300)
    assert ann_entry["x"] >= source_entry["x"] + source_entry["width"] - 0.5
    for existing in before_nodes:
        assert not boxes_overlap(existing, ann_entry), (existing, ann_entry)
    assert dom.text_of(automation, "[data-testid=canvas-notice]") == f"已创建批注节点「{ann_name}」"

    # 验证原图未变、磁盘落盘 PNG 烧录两处批注且右下角保持 Alpha == 0
    source_after = dom.get_node(automation, source_id)
    for key in ("current_asset_id", "selected_version_id", "version_count", "node_references"):
        assert source_after[key] == source_before[key], (key, source_before[key], source_after[key])
    source_asset = dom.mygo_call(automation, "Assets.GetAsset", source_asset_id)
    assert sha256_hex(media_root / source_asset["relative_path"]) == source_sha

    ann_asset = dom.mygo_call(automation, "Assets.GetAsset", ann_entry["node"]["current_asset_id"])
    src_w, src_h, src_rgba = read_png_rgba(source_file)
    out_w, out_h, out_rgba = read_png_rgba(media_root / ann_asset["relative_path"])
    assert (src_w, src_h) == (400, 300) and (out_w, out_h) == (400, 300), (src_w, src_h, out_w, out_h)
    corner_idx = (292 * 400 + 392) * 4
    assert out_rgba[corner_idx + 3] == 0, out_rgba[corner_idx : corner_idx + 4]
    for bbox in ann_bboxes:
        changed = _count_changed_pixels(
            src_rgba,
            out_rgba,
            400,
            300,
            int(bbox["x"]) - 4,
            int(bbox["y"]) - 4,
            int(bbox["x"] + bbox["w"]) + 5,
            int(bbox["y"] + bbox["h"]) + 5,
        )
        assert changed >= 40, (bbox, changed)

    deriv_rows = db.query_readonly(
        db_path,
        "SELECT operation, params_json FROM asset_derivations WHERE asset_id=?",
        (ann_entry["node"]["current_asset_id"],),
    )
    assert len(deriv_rows) == 1 and deriv_rows[0]["operation"] == "image_annotate", deriv_rows
    assert json.loads(deriv_rows[0]["params_json"]) == {"source_width": 400, "source_height": 300}
    assert ann_id
