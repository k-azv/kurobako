"""单节点视觉缩放桌面 E2E 闭环：真实指针角点放大、名称/连线/搜索跟随、双向撤销重做、重启持久化与原始像素导出"""

from __future__ import annotations

import json
from pathlib import Path
import time
from typing import Any

from . import dom, undo_flow
from .harness import Automation, wait_for, wait_until
from .media_fixtures import wait_export_bytes, write_png
from .remote_desktop import KEY_ESC, KEY_F, KEY_Z, RemoteDesktopSession, read_png_rgb


def _read_resize_geometry(
    automation: Automation, left_id: str, hero_id: str, right_id: str
) -> dict[str, Any]:
    return automation.eval(
        f"const hero=document.querySelector('[data-id=\"{hero_id}\"]'),"
        "card=hero?.querySelector('.node-main-card'),"
        f"name=document.querySelector('[data-testid=node-name-label-floating-{hero_id}]'),"
        "inH=hero?.querySelector('.target'),outH=hero?.querySelector('.source'),"
        f"inP=document.querySelector('.react-flow__edge[data-id=\"{left_id}->{hero_id}\"] .react-flow__edge-path'),"
        f"outP=document.querySelector('.react-flow__edge[data-id=\"{hero_id}->{right_id}\"] .react-flow__edge-path');"
        "if(!hero||!card||!name||!inH||!outH||!inP||!outP)return null;"
        "const r=el=>{const b=el.getBoundingClientRect();return {left:b.left,top:b.top,right:b.right,bottom:b.bottom,width:b.width,height:b.height};};"
        "const c=el=>{const b=el.getBoundingClientRect();return {x:b.left+b.width/2,y:b.top+b.height/2};};"
        "const ep=(p,atEnd)=>{const m=p.getScreenCTM(),len=p.getTotalLength(),pt=p.getPointAtLength(atEnd?len:0);"
        "return {x:m.a*pt.x+m.c*pt.y+m.e,y:m.b*pt.x+m.d*pt.y+m.f};};"
        "return {card:r(card),name:{...r(name),scrollWidth:name.scrollWidth,clientWidth:name.clientWidth},inHandle:c(inH),outHandle:c(outH),"
        "inEdgeEnd:ep(inP,true),outEdgeStart:ep(outP,false),z:Number(getComputedStyle(hero).zIndex)};"
    )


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


def _assert_followers_and_edges(
    before_geom: dict[str, Any],
    after_geom: dict[str, Any],
    after_layout: dict[str, Any],
    ratio: float,
) -> None:
    card, name, before_name = after_geom["card"], after_geom["name"], before_geom["name"]
    assert abs(card["width"] - after_layout["width"]) < 2 and abs(card["height"] - after_layout["height"]) < 2, after_geom
    assert abs(card["height"] - card["width"] / ratio) < 2.0, after_geom
    # 外置名称利用新增卡片宽度展开更多字符（max-w: calc(100% - 4px)）并紧随卡片顶部 6px
    assert before_name["scrollWidth"] > before_name["clientWidth"], before_geom
    assert name["width"] > before_name["width"] + 60 and name["scrollWidth"] <= name["clientWidth"] + 1 and name["width"] <= card["width"] - 2, (before_name, name, card)
    assert abs(name["left"] - (card["left"] + 2.0)) < 2.0 and abs((card["top"] - name["bottom"]) - 6.0) < 2.0, after_geom
    card_mid_y = card["top"] + card["height"] / 2
    assert abs(after_geom["inHandle"]["x"] - card["left"]) < 2.0, after_geom
    assert abs(after_geom["outHandle"]["x"] - card["right"]) < 2.0, after_geom
    assert abs(after_geom["inHandle"]["y"] - card_mid_y) < 2.0, after_geom
    assert abs(after_geom["outHandle"]["y"] - card_mid_y) < 2.0, after_geom
    # 10px 端口圆点的连线附着在外缘（card.left - 5 / card.right + 5）
    assert abs(after_geom["inEdgeEnd"]["x"] - (card["left"] - 5.0)) < 2.0, after_geom
    assert abs(after_geom["inEdgeEnd"]["y"] - card_mid_y) < 2.0, after_geom
    assert abs(after_geom["outEdgeStart"]["x"] - (card["right"] + 5.0)) < 2.0, after_geom
    assert abs(after_geom["outEdgeStart"]["y"] - card_mid_y) < 2.0, after_geom
    assert after_geom["outEdgeStart"]["x"] - before_geom["outEdgeStart"]["x"] > 120, (before_geom, after_geom)
    assert after_geom["outEdgeStart"]["y"] - before_geom["outEdgeStart"]["y"] > 30, (before_geom, after_geom)


def _verify_search_centers_resized(
    automation: Automation, rd: RemoteDesktopSession, hero_id: str, hero_name: str
) -> None:
    automation.eval("document.querySelector('.ticket-canvas').focus();return true;")
    rd.press_keycode(KEY_F, ctrl=True)
    dom.wait_selector(automation, "[data-testid=canvas-search-input]", "resize search bar open", visible=True)
    dom.set_input(automation, "canvas-search-input", hero_name)
    wait_for(
        automation,
        "return document.querySelector('[data-testid=canvas-search-count]')?.textContent.trim()==='1 / 1';",
        "resize search match 1 / 1",
    )
    wait_for(
        automation,
        f"const c=document.querySelector('.ticket-canvas').getBoundingClientRect(),"
        f"card=document.querySelector('[data-id=\"{hero_id}\"] .node-main-card').getBoundingClientRect();"
        "return Math.abs((card.left+card.right)/2-(c.left+c.width/2))<3"
        "&&Math.abs((card.top+card.bottom)/2-(c.top+c.height/2))<3;",
        "search centers enlarged node",
    )
    dom.wait_viewport_stable(automation, "resize search viewport")
    rd.press_keycode(KEY_ESC)
    dom.wait_selector(automation, "[data-testid=canvas-search-bar]", "resize search close", absent=True)


def _verify_resize_undo_redo_shortcuts(
    automation: Automation,
    rd: RemoteDesktopSession,
    project: str,
    hero_id: str,
    hero_name: str,
    after_layout: dict[str, Any],
) -> None:
    automation.eval(
        "document.querySelector('.ticket-canvas').focus();"
        "window.__resizeKeyProbe=[];"
        "window.__resizeKeyListener=e=>{if(String(e.key).toLowerCase()==='z')"
        "window.__resizeKeyProbe.push({ctrl:e.ctrlKey,shift:e.shiftKey,trusted:e.isTrusted,prevented:e.defaultPrevented});};"
        "window.addEventListener('keydown',window.__resizeKeyListener);return true;"
    )
    try:
        rd.press_keycode(KEY_Z, ctrl=True)
        wait_for(
            automation,
            f"const ls=await window.mygo.call('Projects.GetCanvasLayouts',{json.dumps(project)},[{json.dumps(hero_id)}]);"
            "return ls.length===1&&Math.abs(ls[0].width-224)<0.5&&Math.abs(ls[0].height-126)<0.5;",
            "Ctrl+Z restores default persisted layout",
        )
        _wait_card_size(automation, hero_id, 224, 140, "Ctrl+Z restores rendered card size")
        undo_state = dom.mygo_call(automation, "Undo.State", project)
        assert undo_state["can_redo"] is True and undo_state["next_redo_kind"] == "resize_node", undo_state
        undo_flow.wait_clickable_undo_notice(automation, f"已撤销：{hero_name} · 调整大小", "resize undo notice")

        rd.press_keycode(KEY_Z, ctrl=True, shift=True)
        wait_for(
            automation,
            f"const ls=await window.mygo.call('Projects.GetCanvasLayouts',{json.dumps(project)},[{json.dumps(hero_id)}]);"
            f"return ls.length===1&&Math.abs(ls[0].width-{after_layout['width']})<0.5&&Math.abs(ls[0].height-{after_layout['height']})<0.5;",
            "Ctrl+Shift+Z reapplies custom persisted layout",
        )
        _wait_card_size(
            automation,
            hero_id,
            after_layout["width"],
            after_layout["height"],
            "Ctrl+Shift+Z reapplies rendered card size",
        )
        probe = automation.eval("return window.__resizeKeyProbe.slice();")
    finally:
        automation.eval(
            "window.removeEventListener('keydown',window.__resizeKeyListener);"
            "delete window.__resizeKeyListener;delete window.__resizeKeyProbe;return true;"
        )
    assert any(e["ctrl"] and not e["shift"] and e["trusted"] and e["prevented"] for e in probe), probe
    assert any(e["ctrl"] and e["shift"] and e["trusted"] and e["prevented"] for e in probe), probe
    undo_flow.verify_notice_click_after_pan(
        automation,
        hero_id,
        f"已重做：{hero_name} · 调整大小",
        rd,
        open_config=False,
        label="resize redo notice click",
    )


def verify_node_resize(
    automation: Automation, env: dict[str, str], project: str, temp_path: Path
) -> dict[str, Any]:
    """在真实 WebKitGTK 生产二进制下执行单节点角点拖拽等比缩放、几何跟随与双向撤销重做"""
    if dom.exists(automation, "[data-testid=canvas-search-bar]"):
        dom.press_escape(automation, "[data-testid=canvas-search-input]")
        dom.wait_selector(automation, "[data-testid=canvas-search-bar]", "search close before resize", absent=True)
    if dom.exists(automation, "[data-testid=node-configuration-dock]"):
        dom.close_config(automation)

    # 将已有节点移出 1280×860 视口，确保角点拖拽与左右连线无遮挡
    existing = dom.node_ids(automation)
    if existing:
        dom.mygo_call(
            automation,
            "Projects.UpdateNodePositions",
            project,
            [
                {"id": nid, "x": 120 + (idx % 4) * 320, "y": 1200 + (idx // 4) * 320, "z_index": 1 + idx}
                for idx, nid in enumerate(existing)
            ],
        )
        dom.flush_pending(automation)
    dom.mygo_call(automation, "Projects.UpdateViewport", project, {"x": 0, "y": 0, "zoom": 1.0})
    wait_for(
        automation,
        "const w=document.querySelector('[data-testid=\"workspace\"]');"
        "return Math.abs(Number(w.dataset.viewportX))<0.5&&Math.abs(Number(w.dataset.viewportY))<0.5&&Math.abs(Number(w.dataset.viewportZoom)-1)<0.01;",
        "viewport reset for node resize",
    )

    left_id = dom.add_node(automation, "image")
    hero_id = dom.add_node(automation, "image")
    right_id = dom.add_node(automation, "image")
    # 使用非 16:9 比例 (320×200 = 1.6)，验证等比锁定底层素材固有比例而非硬编码 16:9
    hero_png = write_png(temp_path / "resize-hero.png", 320, 200, (66, 120, 178))
    raw_bytes = hero_png.read_bytes()
    dom.import_node_media(automation, hero_id, hero_png)
    wait_for(
        automation,
        f"const m=(await window.mygo.call('Nodes.GetNode',{json.dumps(hero_id)})).media;"
        "return Boolean(m&&m.width===320&&m.height===200);",
        "hero image intrinsic dimensions",
    )
    hero_name = "Resize Hero Long Title For Truncation Expansion Check"
    dom.rename_node(automation, hero_id, hero_name)
    dom.mygo_call(
        automation,
        "Projects.UpdateNodePositions",
        project,
        [
            {"id": left_id, "x": 80, "y": 200, "z_index": 10},
            {"id": hero_id, "x": 400, "y": 200, "z_index": 15},
            {"id": right_id, "x": 940, "y": 200, "z_index": 20},
        ],
    )
    dom.flush_pending(automation)
    wait_for(
        automation,
        f"const m=new DOMMatrixReadOnly(getComputedStyle(document.querySelector('[data-id=\"{hero_id}\"]')).transform);"
        "return Math.abs(m.m41-400)<0.5&&Math.abs(m.m42-200)<0.5;",
        "hero node arranged",
    )
    dom.connect_nodes(automation, left_id, hero_id)
    dom.connect_nodes(automation, hero_id, right_id)
    wait_for(
        automation,
        f"return Boolean(document.querySelector('.react-flow__edge[data-id=\"{left_id}->{hero_id}\"]')&&"
        f"document.querySelector('.react-flow__edge[data-id=\"{hero_id}->{right_id}\"]'));",
        "resize fixture edges",
    )
    _wait_card_size(automation, hero_id, 224, 140, "initial hero card intrinsic 224x140")
    before_layout = _node_layout(automation, project, hero_id)
    assert abs(before_layout["width"] - 224) < 0.5 and before_layout["z_index"] == 15, before_layout
    before_geom = _read_resize_geometry(automation, left_id, hero_id, right_id)
    assert before_geom is not None

    with RemoteDesktopSession(env) as rd:
        for _ in range(3):
            if automation.eval("return document.hasFocus();"):
                break
            rd.press_tab()
            time.sleep(0.15)
        dom.deselect_canvas(automation)
        # 单击外置名称完成单选，保持生成面板关闭以便直观操作角点手柄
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

        after_layout = wait_until(
            _enlarged_layout,
            "persisted enlarged hero layout",
            timeout=10.0,
        )
        ratio = 320 / 200
        assert abs(after_layout["x"] - 400) < 2 and abs(after_layout["y"] - 200) < 2, after_layout
        assert abs(after_layout["height"] - after_layout["width"] / ratio) < 0.5, after_layout
        assert after_layout["z_index"] == before_layout["z_index"], (before_layout, after_layout)

        _wait_card_size(automation, hero_id, after_layout["width"], after_layout["height"], "DOM card resized")
        time.sleep(0.2)
        after_geom = _read_resize_geometry(automation, left_id, hero_id, right_id)
        assert after_geom is not None
        _assert_followers_and_edges(before_geom, after_geom, after_layout, ratio)
        _verify_search_centers_resized(automation, rd, hero_id, hero_name)
        _verify_resize_undo_redo_shortcuts(automation, rd, project, hero_id, hero_name, after_layout)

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
