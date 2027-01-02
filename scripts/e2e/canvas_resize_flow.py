"""单节点视觉缩放核心桌面 E2E：真实指针角点放大、重启持久化与原分辨率导出不变"""

from __future__ import annotations

import json
from pathlib import Path
from typing import Any

from . import dom
from .harness import Automation, wait_for, wait_until
from .media_fixtures import wait_export_bytes, write_png
from .remote_desktop import RemoteDesktopSession, read_png_rgb


def _node_layout(automation: Automation, project: str, node_id: str) -> dict[str, Any]:
    layouts = dom.mygo_call(automation, "Projects.GetCanvasLayouts", project, [node_id])
    assert len(layouts) == 1, (node_id, layouts)
    return layouts[0]


def _wait_card_size(
    automation: Automation, node_id: str, width: float, height: float, label: str
) -> None:
    wait_for(
        automation,
        f"const c=document.querySelector('[data-id=\"{node_id}\"] .node-main-card')?.getBoundingClientRect();"
        f"return Boolean(c&&Math.abs(c.width-{width})<2&&Math.abs(c.height-{height})<2);",
        label,
    )


def verify_node_resize(
    automation: Automation, env: dict[str, str], project: str, temp_path: Path
) -> dict[str, Any]:
    """在真实 WebKitGTK 生产二进制下执行单节点角点拖拽等比放大"""
    if dom.exists(automation, "[data-testid=canvas-search-bar]"):
        dom.press_escape(automation, "[data-testid=canvas-search-input]")
        dom.wait_selector(automation, "[data-testid=canvas-search-bar]", "search close before resize", absent=True)
    if dom.exists(automation, "[data-testid=node-configuration-dock]"):
        dom.close_config(automation)

    existing = dom.node_ids(automation)
    if existing:
        existing_positions = [
            {"id": nid, "x": 120 + (idx % 4) * 320, "y": 1200 + (idx // 4) * 320, "z_index": 1 + idx}
            for idx, nid in enumerate(existing)
        ]
        dom.mygo_call(
            automation,
            "Projects.UpdateNodePositions",
            project,
            existing_positions,
        )
        dom.flush_pending(automation)
        dom.wait_node_positions(
            automation,
            {item["id"]: (float(item["x"]), float(item["y"])) for item in existing_positions},
            "existing nodes cleared for resize",
        )

    hero_id = dom.add_node(automation, "image")
    # 使用非 16:9 比例 (320×200 = 1.6)，验证等比锁定底层素材固有比例
    hero_png = write_png(temp_path / "resize-hero.png", 320, 200, (66, 120, 178))
    raw_bytes = hero_png.read_bytes()
    dom.import_node_media(automation, hero_id, hero_png)
    wait_for(
        automation,
        f"const m=(await window.mygo.call('Nodes.GetNode',{json.dumps(hero_id)})).media;"
        "return Boolean(m&&m.width===320&&m.height===200);",
        "hero image intrinsic dimensions",
    )
    hero_name = "Resize Hero"
    dom.rename_node(automation, hero_id, hero_name)
    dom.mygo_call(
        automation,
        "Projects.UpdateNodePositions",
        project,
        [{"id": hero_id, "x": 400, "y": 200, "z_index": 15}],
    )
    dom.flush_pending(automation)
    dom.wait_node_positions(automation, {hero_id: (400.0, 200.0)}, "hero node positioned for resize")
    # add_node 自动落位会触发视角居中，必须在移动 hero_id 之后重置视口，避免节点落在视口外
    dom.mygo_call(automation, "Projects.UpdateViewport", project, {"x": 0, "y": 0, "zoom": 1.0})
    wait_for(
        automation,
        "const w=document.querySelector('[data-testid=\"workspace\"]');"
        "return Math.abs(Number(w.dataset.viewportX))<0.5&&Math.abs(Number(w.dataset.viewportY))<0.5&&Math.abs(Number(w.dataset.viewportZoom)-1)<0.01;",
        "viewport reset for node resize",
    )
    _wait_card_size(automation, hero_id, 224, 140, "initial hero card intrinsic 224x140")
    before_layout = _node_layout(automation, project, hero_id)

    with RemoteDesktopSession(env) as rd:
        rd.ensure_focus(automation)
        dom.deselect_canvas(automation)
        rd.click_selector(automation, f"[data-testid=node-name-label-floating-{hero_id}]")
        se_sel = f"[data-testid=resize-handle-{hero_id}-se]"
        dom.wait_selector(automation, se_sel, "hero SE resize handle", visible=True)
        handle_pt = automation.eval(
            f"const h=document.querySelector({json.dumps(se_sel)}),r=h.getBoundingClientRect();"
            "const x=r.left+r.width/2,y=r.top+r.height/2,hit=document.elementFromPoint(x,y);"
            f"return {{x,y,onHandle:Boolean(hit&&hit.closest({json.dumps(se_sel)}))}};"
        )
        assert handle_pt["onHandle"], handle_pt
        rd.drag_pointer(
            automation,
            (handle_pt["x"], handle_pt["y"]),
            (handle_pt["x"] + 160, handle_pt["y"] + 100),
            steps=10,
        )
        dom.flush_pending(automation)

        def _enlarged_layout() -> dict[str, Any] | None:
            layout = _node_layout(automation, project, hero_id)
            return layout if layout["width"] > 350 else None

        after_layout = wait_until(_enlarged_layout, "persisted enlarged hero layout", timeout=10.0)
        ratio = 320 / 200
        assert abs(after_layout["height"] - after_layout["width"] / ratio) < 0.5, after_layout
        assert after_layout["z_index"] == before_layout["z_index"], (before_layout, after_layout)
        _wait_card_size(automation, hero_id, after_layout["width"], after_layout["height"], "DOM card resized")

    dom.flush_pending(automation)
    return {
        "node_id": hero_id,
        "name": hero_name,
        "width": after_layout["width"],
        "height": after_layout["height"],
        "z_index": after_layout["z_index"],
        "raw_width": 320,
        "raw_height": 200,
        "raw_bytes": raw_bytes,
    }


def verify_node_resize_persisted(
    automation: Automation, project: str, resize_state: dict[str, Any], temp_path: Path
) -> None:
    """校验重启后自定义显示尺寸完整还原，且底层素材元数据与导出文件保持原始像素分辨率"""
    hero_id = resize_state["node_id"]
    hero_layout = _node_layout(automation, project, hero_id)
    assert abs(hero_layout["width"] - resize_state["width"]) < 0.01, (hero_layout, resize_state)
    assert abs(hero_layout["height"] - resize_state["height"]) < 0.01, (hero_layout, resize_state)
    assert hero_layout["z_index"] == resize_state["z_index"], (hero_layout, resize_state)
    dom.click(automation, "[data-testid=zoom-level]")
    wait_for(
        automation,
        "return Math.abs(Number(document.querySelector('[data-testid=\"workspace\"]').dataset.viewportZoom)-1)<0.01;",
        "restart zoom 100% for resized hero check",
    )
    _wait_card_size(
        automation, hero_id, resize_state["width"], resize_state["height"], "restored enlarged card size"
    )
    hero_media = dom.get_node(automation, hero_id)["media"]
    assert hero_media["width"] == resize_state["raw_width"] and hero_media["height"] == resize_state["raw_height"], hero_media
    export_path = temp_path / "resize-hero-exported.png"
    dom.install_native_responses(automation, {"MediaFiles.ChooseExportPath": str(export_path)})
    dom.node_context(automation, hero_id, "node-context-export")
    wait_export_bytes(export_path, resize_state["raw_bytes"])
    exp_w, exp_h, _ = read_png_rgb(export_path)
    assert (exp_w, exp_h) == (resize_state["raw_width"], resize_state["raw_height"]), (exp_w, exp_h)
