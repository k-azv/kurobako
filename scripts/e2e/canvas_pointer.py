"""画布可信指针交互验收：真实 evdev 框选、画布工具模式与底部 HUD 布局"""

from __future__ import annotations

import json
from pathlib import Path
import time
from typing import Any

from . import dom
from .harness import Automation, SuiteContext, wait_for, wait_until
from .remote_desktop import (
    BTN_LEFT,
    BTN_RIGHT,
    KEY_ESC,
    KEY_H,
    KEY_SPACE,
    KEY_TAB,
    KEY_V,
    RemoteDesktopSession,
)


def _blank_point(automation: Automation, x: float, y: float) -> tuple[float, float]:
    for dx, dy in ((0, 0), (-24, 0), (0, -24), (-48, -24), (-24, -48), (-48, -48), (-72, -72)):
        px, py = x + dx, y + dy
        if px < 8 or py < 8:
            continue
        blank = automation.eval(
            f"const h=document.elementFromPoint({px},{py});"
            "return !!h&&h.classList.contains('react-flow__pane');"
        )
        if blank:
            return px, py
    raise AssertionError(f"no blank pane point near ({x}, {y})")


def _node_rects(automation: Automation, node_ids: list[str]) -> dict[str, dict[str, float]]:
    return automation.eval(
        f"const ids={json.dumps(node_ids)};"
        "return Object.fromEntries(ids.map(id=>{"
        "const n=document.querySelector('[data-id=\"'+id+'\"]');"
        "if(!n)throw new Error('missing node '+id);"
        "const r=n.getBoundingClientRect();"
        "return [id,{left:r.left,top:r.top,right:r.right,bottom:r.bottom,width:r.width,height:r.height}];"
        "}));"
    )


def _viewport(automation: Automation) -> tuple[float, float, float]:
    values = automation.eval(
        "const w=document.querySelector('[data-testid=\"workspace\"]');"
        "return [Number(w.dataset.viewportX),Number(w.dataset.viewportY),Number(w.dataset.viewportZoom)];"
    )
    return float(values[0]), float(values[1]), float(values[2])


def _assert_viewport_changed(
    before: tuple[float, float, float], after: tuple[float, float, float], label: str
) -> None:
    delta = abs(after[0] - before[0]) + abs(after[1] - before[1])
    assert delta > 8, (label, before, after)


def _selection_state(automation: Automation) -> dict[str, Any]:
    return automation.eval(
        "return {selected:document.querySelectorAll('.react-flow__node.selected').length,"
        "rect:!!document.querySelector('.react-flow__nodesselection-rect'),"
        "dock:!!document.querySelector('[data-testid=node-configuration-dock]'),"
        "editor:!!document.querySelector('.text-editor-window'),"
        "viewer:!!document.querySelector('[data-testid=media-viewer]'),"
        "nameEditor:!!document.querySelector('.node-name-editor')};"
    )


def _canvas_positions(automation: Automation, project: str, node_ids: list[str]) -> dict[str, tuple[float, float]]:
    canvas = dom.mygo_call(automation, "Projects.GetCanvas", project)
    wanted = set(node_ids)
    return {
        entry["node"]["id"]: (entry["x"], entry["y"])
        for entry in canvas["nodes"]
        if entry["node"]["id"] in wanted
    }


def _drag_start(automation: Automation, label: str, node_id: str) -> tuple[float, float]:
    if label == "card":
        rect = _node_rects(automation, [node_id])[node_id]
        return rect["left"] + rect["width"] / 2, rect["top"] + rect["height"] / 2
    if label == "port":
        point = automation.eval(
            f"const h=document.querySelector('[data-id=\"{node_id}\"] .react-flow__handle.source').getBoundingClientRect();"
            "return {x:h.left+h.width/2,y:h.top+h.height/2};"
        )
        return float(point["x"]), float(point["y"])
    if label == "title":
        point = automation.eval(
            f"const t=document.querySelector('[data-testid=node-name-label-floating-{node_id}]').getBoundingClientRect();"
            "return {x:t.left+t.width/2,y:t.top+t.height/2};"
        )
        return float(point["x"]), float(point["y"])
    if label == "selection":
        point = automation.eval(
            "const r=document.querySelector('.react-flow__nodesselection-rect').getBoundingClientRect();"
            "return {x:r.left+r.width/2,y:r.top+r.height/2};"
        )
        return float(point["x"]), float(point["y"])
    return _blank_point(
        automation,
        automation.eval("return innerWidth*0.5;"),
        automation.eval("return innerHeight*0.65;"),
    )


def _drag(
    automation: Automation,
    env: dict[str, str],
    start: tuple[float, float],
    end: tuple[float, float],
    rd: RemoteDesktopSession | None,
) -> None:
    if rd is not None:
        rd.drag_pointer(automation, start, end)
        return
    with RemoteDesktopSession(env) as session:
        session.drag_pointer(automation, start, end)


def marquee_around(
    automation: Automation,
    env: dict[str, str],
    node_ids: list[str],
    *,
    padding: float = 18.0,
    rd: RemoteDesktopSession | None = None,
) -> None:
    rects = _node_rects(automation, node_ids)
    left = min(rect["left"] for rect in rects.values()) - padding
    top = min(rect["top"] for rect in rects.values()) - padding
    right = max(rect["right"] for rect in rects.values()) + padding
    bottom = max(rect["bottom"] for rect in rects.values()) + padding
    start = _blank_point(automation, left, top)
    _drag(automation, env, start, (right, bottom), rd)


def marquee_partial(
    automation: Automation,
    env: dict[str, str],
    left_node: str,
    right_node: str,
    *,
    overlap: float = 40.0,
    rd: RemoteDesktopSession | None = None,
) -> None:
    rects = _node_rects(automation, [left_node, right_node])
    left_rect, right_rect = rects[left_node], rects[right_node]
    start = _blank_point(
        automation,
        min(left_rect["left"], right_rect["left"]) - 20,
        min(left_rect["top"], right_rect["top"]) - 20,
    )
    end = (
        right_rect["left"] + min(overlap, right_rect["width"] / 3),
        min(left_rect["top"], right_rect["top"]) + overlap,
    )
    _drag(automation, env, start, end, rd)


def marquee_single(
    automation: Automation,
    env: dict[str, str],
    node_id: str,
    *,
    rd: RemoteDesktopSession | None = None,
) -> None:
    rect = _node_rects(automation, [node_id])[node_id]
    start = _blank_point(automation, rect["left"] - 20, rect["top"] - 20)
    end = (rect["left"] + min(40.0, rect["width"] / 3), rect["top"] + 40.0)
    _drag(automation, env, start, end, rd)


def _hud_layout(automation: Automation) -> dict[str, Any]:
    return automation.eval(
        "const r=s=>{const e=document.querySelector(s);return e?e.getBoundingClientRect():null};"
        "const bar=r('[data-testid=canvas-view-controls]'),fb=r('[data-testid=canvas-bottom-feedback]'),dock=r('[data-testid=node-configuration-dock]');"
        "return {vw:innerWidth,vh:innerHeight,"
        "bar:bar&&{l:bar.left,t:bar.top,r:bar.right,b:bar.bottom},"
        "feedback:fb&&{t:fb.top,b:fb.bottom},"
        "dock:dock&&{t:dock.top,b:dock.bottom},"
        "feedbackCount:document.querySelectorAll('[data-testid=canvas-bottom-feedback] > *').length,"
        "paneCursor:getComputedStyle(document.querySelector('.react-flow__pane')).cursor,"
        "barHit:!!document.elementFromPoint((bar.left+bar.right)/2,bar.top+bar.height/2)?.closest('[data-testid=canvas-view-controls]'),"
        "zoomControls:!!document.querySelector('[data-testid=canvas-zoom-controls]')};"
    )


def _assert_bottom_hud(layout: dict[str, Any], *, require_feedback: bool = False) -> None:
    bar = layout["bar"]
    feedback = layout["feedback"]
    assert bar is not None, layout
    assert abs((bar["l"] + bar["r"]) / 2 - layout["vw"] / 2) <= 1.5, layout
    assert bar["b"] <= layout["vh"] - 8, layout
    assert layout["barHit"], layout
    assert not layout["zoomControls"], layout
    assert feedback is not None and feedback["b"] <= bar["t"] - 8, layout
    if require_feedback:
        assert layout["feedbackCount"] >= 1, layout
    dock = layout["dock"]
    if dock is not None:
        limit = feedback["t"] if layout["feedbackCount"] else bar["t"]
        assert dock["b"] <= limit - 4, layout


def _cursor(automation: Automation, selector: str) -> str:
    return automation.eval(f"return getComputedStyle(document.querySelector({json.dumps(selector)})).cursor;")


def _ensure_keyboard_focus(automation: Automation, rd: RemoteDesktopSession) -> None:
    for _ in range(3):
        if automation.eval("return document.hasFocus();"):
            return
        rd.press_tab()
        time.sleep(0.2)
    raise AssertionError("page never gained keyboard focus")


def _install_deferred_export(automation: Automation) -> None:
    automation.eval(
        "(()=>{const h=window.webkit.messageHandlers.mygo;"
        "if(!window.__e2eExport){const orig=h.postMessage.bind(h);"
        "window.__e2eExport={orig,pending:null,count:0};"
        "h.postMessage=(msg)=>{const p=JSON.parse(msg.slice(msg.indexOf('{')));"
        "if(p.m==='MediaFiles.ChooseExportPath'){window.__e2eExport.count+=1;window.__e2eExport.pending=p;return;}"
        "return orig(msg);};}window.__e2eExport.pending=null;window.__e2eExport.count=0;return true;})()"
    )


def _resolve_deferred_export(automation: Automation, target: str | Path) -> None:
    automation.eval(
        "const p=window.__e2eExport?.pending;if(!p)throw new Error('missing pending export');"
        f"window.__e2eExport.pending=null;window.__mygo.receive([{{t:'reply',k:p.k,id:p.id,ok:true,v:{json.dumps(str(target))}}}]);return true;"
    )


def _uninstall_deferred_export(automation: Automation) -> None:
    automation.eval(
        "if(window.__e2eExport){window.webkit.messageHandlers.mygo.postMessage=window.__e2eExport.orig;delete window.__e2eExport;}return true;"
    )


def verify_canvas_tool_modes(
    automation: Automation,
    env: dict[str, str],
    ctx: SuiteContext,
    project: str,
    image_a: str,
    image_b: str,
    text_node: str,
    temp_path: Path,
) -> None:
    """真实 evdev 指针与键盘验证框选、Select/Hand、Space 准模式与底部 HUD 布局"""
    with RemoteDesktopSession(env) as rd:
        _ensure_keyboard_focus(automation, rd)
        dom.deselect_canvas(automation)
        rd.click_selector(automation, "[data-testid=zoom-fit]")
        time.sleep(0.4)

        layout = _hud_layout(automation)
        _assert_bottom_hud(layout)
        assert automation.eval("return document.querySelector('.ticket-canvas').dataset.canvasTool;") == "select"
        assert automation.eval("return document.querySelector('[data-testid=canvas-tool-select]').getAttribute('aria-pressed');") == "true"
        assert layout["paneCursor"] == "default", layout

        # 工具栏在框选态下仍可被真实指针命中
        rd.click_selector(automation, "[data-testid=canvas-tool-hand]")
        wait_for(automation, "return document.querySelector('.ticket-canvas').dataset.canvasTool==='hand';", "hand button")
        rd.click_selector(automation, "[data-testid=canvas-tool-select]")
        wait_for(automation, "return document.querySelector('.ticket-canvas').dataset.canvasTool==='select';", "select button")
        blank = _blank_point(automation, automation.eval("return innerWidth*0.5;"), automation.eval("return innerHeight*0.6;"))
        rd.click_point(automation, blank[0], blank[1])

        # 单个节点部分框选：只更新选中态，不弹出生成面板
        before_view = _viewport(automation)
        marquee_single(automation, env, image_a, rd=rd)
        wait_for(automation, "return document.querySelectorAll('.react-flow__node.selected').length===1;", "single marquee")
        state = _selection_state(automation)
        assert not state["dock"], state
        assert _viewport(automation) == before_view, (before_view, _viewport(automation))

        # 部分重叠双节点框选：Partial 规则命中，视口不漂移
        before_view = _viewport(automation)
        marquee_partial(automation, env, image_a, image_b, rd=rd)
        wait_for(
            automation,
            "return document.querySelectorAll('.react-flow__node.selected').length===2&&!!document.querySelector('.react-flow__nodesselection-rect');",
            "partial marquee",
        )
        state = _selection_state(automation)
        assert not state["dock"], state
        assert _viewport(automation) == before_view, (before_view, _viewport(automation))

        # H 持久抓手：全画布抓手光标，节点点击与双击不进入节点界面
        _ensure_keyboard_focus(automation, rd)
        rd.press_keycode(KEY_H)
        wait_for(automation, "return document.querySelector('.ticket-canvas').dataset.canvasTool==='hand';", "hand shortcut")
        assert automation.eval("return document.querySelector('[data-testid=canvas-tool-hand]').getAttribute('aria-pressed');") == "true"
        assert _cursor(automation, ".react-flow__pane") == "grab"
        assert _cursor(automation, f'[data-id="{image_a}"]') == "grab"
        ctx.capture_scene(automation, "kurobako-scene-11-canvas-tool-hand.png")

        rd.click_selector(automation, f'[data-id="{image_a}"] .node-main-card')
        state = _selection_state(automation)
        assert state["selected"] == 2 and not state["dock"], state
        text_rect = _node_rects(automation, [text_node])[text_node]
        rd.move_pointer(automation, text_rect["left"] + 32, text_rect["top"] + 24)
        rd.press_pointer_button(BTN_LEFT)
        time.sleep(0.05)
        rd.press_pointer_button(BTN_LEFT)
        time.sleep(0.15)
        state = _selection_state(automation)
        assert not state["editor"] and not state["viewer"] and not state["dock"], state

        # 节点位置不受抓手拖动影响，所有起点均直接平移视口
        positions_before = _canvas_positions(automation, project, [image_a, image_b, text_node])
        for label in ("card", "port", "title", "selection", "blank"):
            start = _drag_start(automation, label, image_a)
            before_view = _viewport(automation)
            rd.drag_pointer(automation, start, (start[0] + 26, start[1] + 18), steps=6)
            _assert_viewport_changed(before_view, _viewport(automation), f"hand pan from {label}")
            state = _selection_state(automation)
            assert state["selected"] == 2 and state["rect"] and not state["dock"], (label, state)
            assert not state["nameEditor"], (label, state)
        positions_after = _canvas_positions(automation, project, [image_a, image_b, text_node])
        assert positions_after == positions_before, (positions_before, positions_after)

        # 按住拖动期间显示握拳光标
        card_point = _drag_start(automation, "card", image_a)
        rd.move_pointer(automation, card_point[0], card_point[1])
        rd.pointer_down()
        try:
            rd.move_pointer(automation, card_point[0] + 24, card_point[1] + 12)
            wait_for(automation, "return document.querySelector('.ticket-canvas').dataset.canvasPanning==='true';", "panning flag")
            assert _cursor(automation, ".react-flow__pane") == "grabbing"
        finally:
            rd.pointer_up()
        wait_for(automation, "return !document.querySelector('.ticket-canvas').dataset.canvasPanning;", "panning clear")

        # 空白轻点保留多选，节点右键菜单仍可用
        blank = _drag_start(automation, "blank", image_a)
        rd.click_point(automation, blank[0], blank[1])
        state = _selection_state(automation)
        assert state["selected"] == 2 and not state["dock"], state
        node_point = automation.eval(
            f"const r=document.querySelector('[data-id=\"{image_a}\"] .node-main-card').getBoundingClientRect();"
            "return {x:r.left+r.width/2,y:r.top+r.height/2};"
        )
        rd.click_point(automation, node_point["x"], node_point["y"], button=BTN_RIGHT)
        dom.wait_selector(automation, "[data-testid=node-context-menu]", "hand node context menu")
        _ensure_keyboard_focus(automation, rd)
        rd.press_keycode(KEY_ESC)
        wait_until(
            lambda: not dom.exists(automation, "[data-testid=node-context-menu]")
            and not dom.exists(automation, ".ui-menu-popup"),
            "hand node context menu closed",
            timeout=5.0,
            interval=0.03,
        )

        # Space 准模式：按住即为抓手，松开恢复选择
        rd.click_selector(automation, "[data-testid=zoom-fit]")
        time.sleep(0.4)
        blank = _drag_start(automation, "blank", image_a)
        rd.click_point(automation, blank[0], blank[1])
        _ensure_keyboard_focus(automation, rd)
        rd.press_keycode(KEY_V)
        wait_for(automation, "return document.querySelector('.ticket-canvas').dataset.canvasTool==='select';", "back to select")
        blank = _drag_start(automation, "blank", image_a)
        rd.click_point(automation, blank[0], blank[1])
        wait_for(automation, "return document.querySelectorAll('.react-flow__node.selected').length===0;", "selection cleared")
        _ensure_keyboard_focus(automation, rd)
        automation.eval("document.querySelector('.ticket-canvas').focus();return true;")
        rd.key_down(KEY_SPACE)
        wait_for(automation, "return document.querySelector('.ticket-canvas').dataset.canvasTool==='hand';", "space quasimode")
        assert automation.eval("return document.querySelector('[data-testid=canvas-tool-hand]').getAttribute('aria-pressed');") == "true"
        ctx.capture_scene(automation, "kurobako-scene-13-canvas-space-hand.png")
        rd.key_up(KEY_SPACE)
        wait_for(automation, "return document.querySelector('.ticket-canvas').dataset.canvasTool==='select';", "space release")

        # 底部导出回执与生成面板同时存在时避让控制栏
        output = temp_path / "tool-modes-export.png"
        _install_deferred_export(automation)
        try:
            dom.node_context(automation, image_a, "node-context-export")
            wait_for(
                automation,
                "return document.querySelector('[data-testid=media-export-feedback]')?.dataset.state==='choosing';",
                "canvas export choosing",
            )
            _resolve_deferred_export(automation, output)
            wait_for(
                automation,
                "const f=document.querySelector('[data-testid=media-export-feedback][data-placement=canvas]');"
                f"return f?.dataset.state==='saved'&&f.textContent.includes({json.dumps(str(output))});",
                "canvas export receipt",
            )
            _assert_bottom_hud(_hud_layout(automation), require_feedback=True)
            ctx.capture_scene(automation, "kurobako-scene-12-canvas-bottom-feedback.png")

            rd.click_selector(automation, f'[data-id="{image_a}"] .node-main-card')
            wait_for(automation, "return !!document.querySelector('[data-testid=node-configuration-dock]');", "generation panel above hud")
            _assert_bottom_hud(_hud_layout(automation), require_feedback=True)
            ctx.capture_scene(automation, "kurobako-scene-14-canvas-bottom-feedback-panel.png")
            blank = _drag_start(automation, "blank", image_a)
            rd.click_point(automation, blank[0], blank[1])
            wait_until(
                lambda: not dom.exists(automation, "[data-testid=node-configuration-dock]"),
                "generation panel closed by blank press",
                timeout=5.0,
                interval=0.03,
            )

            dom.node_context(automation, image_a, "node-context-export")
            wait_for(
                automation,
                "return document.querySelector('[data-testid=media-export-feedback]')?.dataset.state==='choosing';",
                "export cancel choosing",
            )
            _resolve_deferred_export(automation, "")
            dom.wait_selector(automation, "[data-testid=media-export-feedback]", "export cancel", absent=True)
        finally:
            _uninstall_deferred_export(automation)
