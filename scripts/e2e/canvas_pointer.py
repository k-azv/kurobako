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
    KEY_LEFTSHIFT,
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
        "rect:!!document.querySelector('[data-testid=canvas-multi-selection]'),"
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
            "const r=document.querySelector('[data-testid=canvas-multi-selection]').getBoundingClientRect();"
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
        "const bar=r('[data-testid=canvas-view-controls]'),fb=r('[data-testid=canvas-bottom-feedback]'),dock=r('[data-testid=node-configuration-dock]'),gen=r('[data-testid=configuration-generate]');"
        "return {vw:innerWidth,vh:innerHeight,"
        "bar:bar&&{l:bar.left,t:bar.top,r:bar.right,b:bar.bottom},"
        "feedback:fb&&{t:fb.top,b:fb.bottom},"
        "dock:dock&&{t:dock.top,b:dock.bottom},"
        "feedbackCount:document.querySelectorAll('[data-testid=canvas-bottom-feedback] > *').length,"
        "paneCursor:getComputedStyle(document.querySelector('.react-flow__pane')).cursor,"
        "barHit:!!document.elementFromPoint((bar.left+bar.right)/2,bar.top+bar.height/2)?.closest('[data-testid=canvas-view-controls]'),"
        "dockHit:!gen||!!document.elementFromPoint((gen.left+gen.right)/2,gen.top+gen.height/2)?.closest('[data-testid=node-configuration-dock]'),"
        "zoomControls:!!document.querySelector('[data-testid=canvas-zoom-controls]')};"
    )


def _assert_bottom_hud(layout: dict[str, Any], *, require_feedback: bool = False) -> None:
    bar = layout["bar"]
    feedback = layout["feedback"]
    assert bar is not None, layout
    assert abs((bar["l"] + bar["r"]) / 2 - layout["vw"] / 2) <= 1.5, layout
    assert bar["b"] <= layout["vh"] - 8, layout
    assert layout["barHit"], layout
    assert layout["dockHit"], layout
    assert not layout["zoomControls"], layout
    assert feedback is not None and feedback["b"] <= bar["t"] - 8, layout
    if require_feedback:
        assert layout["feedbackCount"] >= 1, layout
    dock = layout["dock"]
    if dock is not None:
        limit = feedback["t"] if layout["feedbackCount"] else bar["t"]
        assert dock["b"] <= limit - 8, layout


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
        wait_for(
            automation,
            "const active=getComputedStyle(document.querySelector('[data-testid=canvas-tool-select]')),"
            "resting=getComputedStyle(document.querySelector('[data-testid=canvas-tool-hand]'));"
            "const alpha=c=>{const m=/rgba?\\(([^)]+)\\)/.exec(c);if(!m)return 0;"
            "const p=m[1].split(',').map(Number);return p.length<4?1:p[3];};"
            "return alpha(active.backgroundColor)>0.1&&alpha(resting.backgroundColor)===0"
            "&&active.borderColor==='rgba(255, 255, 255, 0.2)';",
            "select active highlight settled",
        )
        assert automation.eval(
            "const s=document.querySelector('[data-testid=canvas-tool-select]'),h=document.querySelector('[data-testid=canvas-tool-hand]');"
            "return s.textContent.trim()===''&&h.textContent.trim()===''"
            "&&s.getAttribute('aria-label')==='选择工具 (V)'&&h.getAttribute('aria-label')==='抓手工具 (H)';"
        )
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
            "return document.querySelectorAll('.react-flow__node.selected').length===2&&!!document.querySelector('[data-testid=canvas-multi-selection]');",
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
        wait_for(
            automation,
            "const active=getComputedStyle(document.querySelector('[data-testid=canvas-tool-hand]')),"
            "resting=getComputedStyle(document.querySelector('[data-testid=canvas-tool-select]'));"
            "const alpha=c=>{const m=/rgba?\\(([^)]+)\\)/.exec(c);if(!m)return 0;"
            "const p=m[1].split(',').map(Number);return p.length<4?1:p[3];};"
            "return alpha(active.backgroundColor)>0.1&&alpha(resting.backgroundColor)===0"
            "&&active.borderColor==='rgba(255, 255, 255, 0.2)';",
            "hand active highlight settled",
        )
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

        # 空白轻点保留多选，已选成员与外框内空白缝隙右键均由多选菜单接管
        blank = _drag_start(automation, "blank", image_a)
        rd.click_point(automation, blank[0], blank[1])
        state = _selection_state(automation)
        assert state["selected"] == 2 and not state["dock"], state
        node_point = automation.eval(
            f"const r=document.querySelector('[data-id=\"{image_a}\"] .node-main-card').getBoundingClientRect();"
            "return {x:r.left+r.width/2,y:r.top+r.height/2};"
        )
        rd.click_point(automation, node_point["x"], node_point["y"], button=BTN_RIGHT)
        dom.wait_selector(automation, "[data-testid=selection-context-menu]", "hand multi selection context menu")
        _ensure_keyboard_focus(automation, rd)
        rd.press_keycode(KEY_ESC)
        wait_until(
            lambda: not dom.exists(automation, "[data-testid=selection-context-menu]")
            and not dom.exists(automation, ".ui-menu-popup"),
            "hand multi selection context menu closed",
            timeout=5.0,
            interval=0.03,
        )

        # Hand 模式下右键多选外框内空白缝隙同样打开多选菜单
        gap_point = automation.eval(
            f"const a=document.querySelector('[data-id=\"{image_a}\"]').getBoundingClientRect(),"
            f"b=document.querySelector('[data-id=\"{image_b}\"]').getBoundingClientRect(),"
            "f=document.querySelector('[data-testid=canvas-multi-selection]').getBoundingClientRect();"
            "const x=(a.right+b.left)/2,y=f.top+f.height/2;"
            "const hit=document.elementFromPoint(x,y);"
            "return {x,y,onPane:!!hit&&hit.classList.contains('react-flow__pane'),inFrame:x>=f.left&&x<=f.right&&y>=f.top&&y<=f.bottom};"
        )
        assert gap_point["onPane"] and gap_point["inFrame"], gap_point
        rd.click_point(automation, gap_point["x"], gap_point["y"], button=BTN_RIGHT)
        dom.wait_selector(automation, "[data-testid=selection-context-menu]", "hand gap selection menu")
        _ensure_keyboard_focus(automation, rd)
        rd.press_keycode(KEY_ESC)
        wait_until(
            lambda: not dom.exists(automation, "[data-testid=selection-context-menu]")
            and not dom.exists(automation, ".ui-menu-popup"),
            "hand gap selection menu closed",
            timeout=5.0,
            interval=0.03,
        )

        # Hand 模式下按一次 Esc 先清空选区，再按一次 Esc 兜底切回 Select
        _ensure_keyboard_focus(automation, rd)
        rd.press_keycode(KEY_ESC)
        wait_for(
            automation,
            "return document.querySelectorAll('.react-flow__node.selected').length===0"
            "&&document.querySelector('.ticket-canvas').dataset.canvasTool==='hand';",
            "first Escape clears selection in hand mode",
        )
        rd.press_keycode(KEY_ESC)
        wait_for(
            automation,
            "return document.querySelector('.ticket-canvas').dataset.canvasTool==='select';",
            "second Escape returns to select mode",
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
        wait_for(
            automation,
            "const active=getComputedStyle(document.querySelector('[data-testid=canvas-tool-hand]')),"
            "resting=getComputedStyle(document.querySelector('[data-testid=canvas-tool-select]'));"
            "const alpha=c=>{const m=/rgba?\\(([^)]+)\\)/.exec(c);if(!m)return 0;"
            "const p=m[1].split(',').map(Number);return p.length<4?1:p[3];};"
            "return alpha(active.backgroundColor)>0.1&&alpha(resting.backgroundColor)===0"
            "&&active.borderColor==='rgba(255, 255, 255, 0.2)';",
            "space quasimode active highlight settled",
        )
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


def _aggregate_state(automation: Automation) -> dict[str, Any]:
    return automation.eval(
        "const w=document.querySelector('[data-testid=canvas-aggregate-wire]'),"
        "p=document.querySelector('[data-testid=canvas-aggregate-pill]'),"
        "path=document.querySelector('.canvas-aggregate-wire-path');"
        "return {wire:!!w,path:!!path,pathSnap:path?.dataset.snap==='true',"
        "pill:p?p.textContent.trim():null,pillSnap:p?.dataset.snap==='true',"
        "target:!!document.querySelector('[data-connection-target]'),"
        "snapHandle:!!document.querySelector('[data-connection-snap]'),"
        "selected:document.querySelectorAll('.react-flow__node.selected').length,"
        "frame:!!document.querySelector('[data-testid=canvas-multi-selection]'),"
        "port:!!document.querySelector('[data-testid=canvas-aggregate-port]')};"
    )


def _free_blank_point(automation: Automation) -> tuple[float, float]:
    point = automation.eval(
        "const hs=[...document.querySelectorAll('.react-flow__handle')].map(h=>{"
        "const r=h.getBoundingClientRect();return {x:r.left+r.width/2,y:r.top+r.height/2};});"
        "for(let fy=0.12;fy<=0.9;fy+=0.05)for(let fx=0.08;fx<=0.92;fx+=0.05){"
        "const x=innerWidth*fx,y=innerHeight*fy,h=document.elementFromPoint(x,y);"
        "if(h&&h.classList.contains('react-flow__pane')"
        "&&!hs.some(p=>Math.hypot(p.x-x,p.y-y)<80))return {x,y};}return null;"
    )
    if not point:
        raise AssertionError("no free blank pane point")
    return float(point["x"]), float(point["y"])


def _port_center(automation: Automation) -> tuple[float, float]:
    point = automation.eval(
        "const p=document.querySelector('[data-testid=canvas-aggregate-port]');"
        "if(!p)throw new Error('missing aggregate port');const r=p.getBoundingClientRect();"
        "return {x:r.left+r.width/2,y:r.top+r.height/2};"
    )
    return float(point["x"]), float(point["y"])


def _glide(
    automation: Automation,
    rd: RemoteDesktopSession,
    start: tuple[float, float],
    end: tuple[float, float],
    *,
    steps: int = 8,
) -> None:
    for step in range(1, steps + 1):
        fraction = step / steps
        rd.move_pointer(
            automation,
            start[0] + (end[0] - start[0]) * fraction,
            start[1] + (end[1] - start[1]) * fraction,
        )
        time.sleep(0.02)
    time.sleep(0.12)


def _wait_target_edges(
    automation: Automation, target: str, edge_count: int, ref_count: int, label: str
) -> None:
    wait_for(
        automation,
        f"if(document.querySelectorAll('.react-flow__edge').length!=={edge_count})return false;"
        f"return (await window.mygo.call('Nodes.GetNode',{json.dumps(target)})).node_references.length==={ref_count};",
        label,
    )


def _config_wire_sources(automation: Automation, target: str) -> list[str]:
    config = dom.get_config(automation, target)
    return [
        slot["source_node_id"]
        for slot in config["references"]
        if slot["kind"] == "node_reference"
    ]


def verify_aggregate_batch_wiring(
    automation: Automation,
    env: dict[str, str],
    ctx: SuiteContext,
    project: str,
    left: str,
    middle: str,
    right: str,
    target: str,
) -> None:
    """真实指针验证聚合输出口批量连线、净增过滤、空间排序与单步撤销"""
    assert not dom.get_node(automation, target)["node_references"], "aggregate target must start without references"
    dom.mygo_call(
        automation,
        "Projects.UpdateNodePositions",
        project,
        [
            {"id": left, "x": 100, "y": 140, "z_index": 40},
            {"id": middle, "x": 420, "y": 140, "z_index": 41},
            {"id": right, "x": 100, "y": 420, "z_index": 42},
            {"id": target, "x": 820, "y": 420, "z_index": 43},
        ],
    )
    dom.flush_pending(automation)
    dom.click(automation, "[data-testid=zoom-fit]")
    time.sleep(0.4)

    # 已存在的同向边在批量连线下被跳过并保留
    dom.connect_nodes(automation, middle, target)
    wait_for(
        automation,
        f"if(!document.querySelector('.react-flow__edge[data-id=\"{middle}->{target}\"]'))return false;"
        f"return (await window.mygo.call('Nodes.GetNode',{json.dumps(target)})).node_references.length===1;",
        "duplicate baseline edge",
    )
    baseline = len(dom.canvas_edges(automation))

    def card_point(node_id: str) -> tuple[float, float]:
        rect = _node_rects(automation, [node_id])[node_id]
        return rect["left"] + rect["width"] / 2, rect["top"] + rect["height"] / 2

    with RemoteDesktopSession(env) as rd:
        _ensure_keyboard_focus(automation, rd)

        def click_member(node_id: str, *, shift: bool = False) -> None:
            x, y = card_point(node_id)
            if not shift:
                rd.click_point(automation, x, y)
                return
            automation.eval("window.dispatchEvent(new Event('blur'));return true;")
            time.sleep(0.05)
            rd.key_down(KEY_LEFTSHIFT)
            try:
                time.sleep(0.15)
                rd.click_point(automation, x, y)
            finally:
                time.sleep(0.1)
                rd.key_up(KEY_LEFTSHIFT)

        click_member(left)
        click_member(middle, shift=True)
        click_member(right, shift=True)
        wait_for(
            automation,
            "return document.querySelectorAll('.react-flow__node.selected').length===3&&!!document.querySelector('[data-testid=canvas-aggregate-port]');",
            "aggregate port for three members",
        )

        geometry = automation.eval(
            "const p=document.querySelector('[data-testid=canvas-aggregate-port]'),f=document.querySelector('[data-testid=canvas-multi-selection]');"
            "const pr=p.getBoundingClientRect(),fr=f.getBoundingClientRect();"
            "const hit=document.elementFromPoint(pr.left+pr.width/2,pr.top+pr.height/2);"
            "return {text:p.textContent.trim(),onTop:hit===p||p.contains(hit),"
            "gap:pr.left-fr.right,portMidY:pr.top+pr.height/2,frameMidY:fr.top+fr.height/2,"
            "portZ:Number(getComputedStyle(p).zIndex),frameZ:Number(getComputedStyle(f).zIndex)};"
        )
        assert geometry["text"] == "3", geometry
        assert geometry["onTop"], geometry
        assert 8 <= geometry["gap"] <= 24, geometry
        assert abs(geometry["portMidY"] - geometry["frameMidY"]) <= 1.5, geometry
        assert geometry["portZ"] > geometry["frameZ"], geometry
        ctx.capture_scene(automation, "kurobako-scene-15-canvas-aggregate-port.png")

        blank = _free_blank_point(automation)
        positions_before = _canvas_positions(automation, project, [left, middle, right])
        start = _port_center(automation)
        rd.move_pointer(automation, start[0], start[1])
        rd.pointer_down()
        try:
            _glide(automation, rd, start, blank)
            wait_for(
                automation,
                "return !!document.querySelector('[data-testid=canvas-aggregate-wire]');",
                "aggregate wire preview",
            )
            state = _aggregate_state(automation)
            assert state["path"] and not state["pathSnap"] and not state["target"], state
            assert state["pill"] == "3" and not state["pillSnap"], state
            ctx.capture_scene(automation, "kurobako-scene-16-canvas-aggregate-wire.png")

            target_center = card_point(target)
            _glide(automation, rd, blank, target_center)
            wait_for(
                automation,
                "return document.querySelector('[data-testid=canvas-aggregate-pill]')?.dataset.snap==='true';",
                "aggregate magnetic target",
            )
            state = _aggregate_state(automation)
            assert state["pill"] == "+2" and state["pillSnap"], state
            assert state["target"] and state["snapHandle"], state
            wait_for(
                automation,
                f"const c=document.querySelector('[data-id=\"{target}\"] .node-main-card'),"
                f"h=document.querySelector('[data-id=\"{target}\"] .target');"
                "if(!c||!h)return false;"
                "if(c.dataset.connectionTarget!=='true'||h.dataset.connectionSnap!=='true')return false;"
                "if(getComputedStyle(h).backgroundColor!=='rgb(244, 246, 250)')return false;"
                "const rim=getComputedStyle(c,'::after');return rim.boxShadow.includes('inset');",
                "aggregate snap highlight",
            )
            ctx.capture_scene(automation, "kurobako-scene-17-canvas-aggregate-snap.png")

            _ensure_keyboard_focus(automation, rd)
            rd.press_keycode(KEY_ESC)
            wait_for(
                automation,
                "return !document.querySelector('[data-testid=canvas-aggregate-wire]')"
                "&&!document.querySelector('[data-connection-target]')"
                "&&!document.querySelector('[data-connection-snap]');",
                "aggregate wire cancelled by Escape",
            )
        finally:
            rd.pointer_up()
        time.sleep(0.3)
        state = _aggregate_state(automation)
        assert state["selected"] == 3 and state["frame"] and state["port"], state
        assert _canvas_positions(automation, project, [left, middle, right]) == positions_before
        _wait_target_edges(automation, target, baseline, 1, "cancel writes nothing")

        # 选区内成员不是有效目标，拖到成员卡身静默取消
        start = _port_center(automation)
        rd.move_pointer(automation, start[0], start[1])
        rd.pointer_down()
        try:
            _glide(automation, rd, start, card_point(middle))
            time.sleep(0.25)
            state = _aggregate_state(automation)
            assert state["wire"] and not state["target"] and not state["snapHandle"], state
            assert state["pill"] == "3" and not state["pillSnap"], state
        finally:
            rd.pointer_up()
        _wait_target_edges(automation, target, baseline, 1, "member target writes nothing")

        # 空白 12px 磁吸有效目标并松手批量写入，胶囊显示净增 +2
        handle_point = automation.eval(
            f"const h=document.querySelector('[data-id=\"{target}\"] .target').getBoundingClientRect();"
            "return {x:h.left+h.width/2,y:h.top+h.height/2};"
        )
        start = _port_center(automation)
        rd.move_pointer(automation, start[0], start[1])
        rd.pointer_down()
        try:
            _glide(automation, rd, start, (float(handle_point["x"]), float(handle_point["y"])))
            wait_for(
                automation,
                "return document.querySelector('[data-testid=canvas-aggregate-pill]')?.textContent.trim()==='+2';",
                "aggregate net increment pill",
            )
            state = _aggregate_state(automation)
            assert state["pillSnap"] and state["target"] and state["snapHandle"], state
        finally:
            rd.pointer_up()
        _wait_target_edges(automation, target, baseline + 2, 3, "aggregate batch write")
        wait_for(
            automation,
            "return document.querySelectorAll('.react-flow__node.selected').length===3"
            "&&!!document.querySelector('[data-testid=canvas-multi-selection]')"
            "&&!!document.querySelector('[data-testid=canvas-aggregate-port]');",
            "selection survives batch wiring",
        )
        assert _config_wire_sources(automation, target) == [middle, left, right], _config_wire_sources(automation, target)

        # 全部成员已连满时净增为 0，不磁吸且松手零写入
        start = _port_center(automation)
        rd.move_pointer(automation, start[0], start[1])
        rd.pointer_down()
        try:
            _glide(automation, rd, start, card_point(target))
            time.sleep(0.25)
            state = _aggregate_state(automation)
            assert state["wire"] and not state["target"] and not state["snapHandle"], state
            assert state["pill"] == "3" and not state["pillSnap"], state
        finally:
            rd.pointer_up()
        _wait_target_edges(automation, target, baseline + 2, 3, "zero net writes nothing")

        # 单步撤销只撤回本次新增边并保留已有同向边与多选态
        _ensure_keyboard_focus(automation, rd)
        dom.canvas_key(automation, "z", control=True)
        _wait_target_edges(automation, target, baseline, 1, "one-step aggregate undo")
        assert _config_wire_sources(automation, target) == [middle], _config_wire_sources(automation, target)
        state = _aggregate_state(automation)
        assert state["selected"] == 3 and state["frame"] and state["port"], state

        # 编辑目标节点草稿提示词后立即从聚合输出口批量连线，首次 Ctrl+Z 仅撤回新增边并保留刚编辑的提示词
        target_x, target_y = card_point(target)
        rd.click_point(automation, target_x, target_y)
        wait_for(
            automation,
            f"return document.querySelector('[data-testid=node-configuration-dock]')?.dataset.nodeId==={json.dumps(target)}"
            "&&!!document.querySelector('[data-testid=configuration-prompt-input]')?.editor;",
            "target dock for prompt flush check",
        )
        edited_prompt = "批量连线前刚编辑的提示词"
        dom.set_prompt(automation, edited_prompt)
        click_member(left)
        click_member(middle, shift=True)
        click_member(right, shift=True)
        wait_for(
            automation,
            "return document.querySelectorAll('.react-flow__node.selected').length===3&&!!document.querySelector('[data-testid=canvas-aggregate-port]');",
            "reselect members after prompt edit",
        )
        start = _port_center(automation)
        rd.move_pointer(automation, start[0], start[1])
        rd.pointer_down()
        try:
            _glide(automation, rd, start, (float(handle_point["x"]), float(handle_point["y"])))
            wait_for(
                automation,
                "return document.querySelector('[data-testid=canvas-aggregate-pill]')?.textContent.trim()==='+2';",
                "aggregate net increment after prompt edit",
            )
        finally:
            rd.pointer_up()
        _wait_target_edges(automation, target, baseline + 2, 3, "aggregate batch write after prompt edit")
        assert dom.config_prompt_text(dom.get_config(automation, target)) == edited_prompt

        _ensure_keyboard_focus(automation, rd)
        dom.canvas_key(automation, "z", control=True)
        _wait_target_edges(automation, target, baseline, 1, "first Ctrl+Z undoes only newly wired edges")
        assert dom.config_prompt_text(dom.get_config(automation, target)) == edited_prompt
        state = _aggregate_state(automation)
        assert state["selected"] == 3 and state["frame"] and state["port"], state

        blank = _free_blank_point(automation)
        rd.click_point(automation, blank[0], blank[1])
        wait_for(
            automation,
            "return document.querySelectorAll('.react-flow__node.selected').length===0;",
            "aggregate cleanup selection",
        )


def verify_multi_selection_boundaries(
    automation: Automation,
    env: dict[str, str],
    project: str,
    left: str,
    middle: str,
    right: str,
    outside: str,
) -> None:
    """真实指针验证多选成员关系、保持/取消边界与成员端口整体隔离"""
    dom.mygo_call(
        automation,
        "Projects.UpdateNodePositions",
        project,
        [
            {"id": left, "x": 100, "y": 160, "z_index": 30},
            {"id": middle, "x": 420, "y": 160, "z_index": 31},
            {"id": right, "x": 740, "y": 160, "z_index": 32},
            {"id": outside, "x": 420, "y": 460, "z_index": 33},
        ],
    )
    dom.flush_pending(automation)
    dom.click(automation, "[data-testid=zoom-fit]")
    time.sleep(0.4)

    def selected_count() -> int:
        return int(
            automation.eval("return document.querySelectorAll('.react-flow__node.selected').length;")
        )

    def frame_visible() -> bool:
        return bool(
            automation.eval(
                "return !!document.querySelector('[data-testid=canvas-multi-selection]')"
                "&&!!document.querySelector('[data-testid=canvas-multi-selection-hit]');"
            )
        )

    def dock_node() -> str | None:
        return automation.eval(
            "const d=document.querySelector('[data-testid=node-configuration-dock]');"
            "return d?d.dataset.nodeId:null;"
        )

    def edge_count() -> int:
        return len(dom.canvas_edges(automation))

    with RemoteDesktopSession(env) as rd:
        _ensure_keyboard_focus(automation, rd)

        def card_point(node_id: str) -> tuple[float, float]:
            rect = _node_rects(automation, [node_id])[node_id]
            return rect["left"] + rect["width"] / 2, rect["top"] + rect["height"] / 2

        def click_node(node_id: str, *, shift: bool = False) -> None:
            x, y = card_point(node_id)
            if not shift:
                rd.click_point(automation, x, y)
                return
            # 合成快捷键测试只派发 keydown，先以 blur 清空 React Flow 的按下键集合
            automation.eval("window.dispatchEvent(new Event('blur'));return true;")
            time.sleep(0.05)
            rd.key_down(KEY_LEFTSHIFT)
            try:
                time.sleep(0.15)
                rd.click_point(automation, x, y)
            finally:
                time.sleep(0.1)
                rd.key_up(KEY_LEFTSHIFT)

        def select_pair() -> None:
            click_node(left)
            wait_for(
                automation,
                "return document.querySelectorAll('.react-flow__node.selected').length===1;",
                "left single selection",
            )
            click_node(right, shift=True)
            wait_for(
                automation,
                "return document.querySelectorAll('.react-flow__node.selected').length===2;",
                "shift adds right member",
            )

        # 已打开生成面板时经修饰键加选进入多选：立即收起旧面板
        click_node(left)
        wait_for(
            automation,
            f"return document.querySelector('[data-testid=node-configuration-dock]')?.dataset.nodeId==={json.dumps(left)};",
            "left generation panel",
        )
        click_node(right, shift=True)
        wait_for(
            automation,
            "return document.querySelectorAll('.react-flow__node.selected').length===2;",
            "shift add enters multi selection",
        )
        assert frame_visible()
        assert dock_node() is None

        # 包围矩形内未选中的中间卡片仍按成员关系加选与减选
        click_node(middle, shift=True)
        wait_for(
            automation,
            "return document.querySelectorAll('.react-flow__node.selected').length===3;",
            "middle node added",
        )
        assert frame_visible() and dock_node() is None
        click_node(middle, shift=True)
        wait_for(
            automation,
            "return document.querySelectorAll('.react-flow__node.selected').length===2;",
            "middle node removed",
        )
        assert frame_visible()

        # 框内未选中节点仍属选区外：从其端口拖线到外部节点且保持原多选
        before_edges = edge_count()
        outside_refs_before = len(
            dom.mygo_call(automation, "Nodes.GetNode", outside)["node_references"]
        )
        start = automation.eval(
            f"const h=document.querySelector('[data-id=\"{middle}\"] .react-flow__handle.source'),r=h.getBoundingClientRect();"
            "const x=r.left+r.width/2,y=r.top+r.height/2;"
            "return {x,y,hit:document.elementFromPoint(x,y)===h};"
        )
        assert start["hit"], start
        outside_x, outside_y = card_point(outside)
        rd.drag_pointer(automation, (start["x"], start["y"]), (outside_x, outside_y))
        dom.wait_edges_and_refs(
            automation, before_edges + 1, {outside: outside_refs_before + 1}, check_config=False
        )
        assert selected_count() == 2 and frame_visible()
        dom.canvas_key(automation, "z", control=True)
        dom.wait_edges_and_refs(
            automation, before_edges, {outside: outside_refs_before}, check_config=False
        )
        assert selected_count() == 2 and frame_visible()

        # 无修饰键轻点已选成员主卡：退回单选并展开该节点生成面板
        click_node(right)
        wait_for(
            automation,
            f"return document.querySelector('[data-testid=node-configuration-dock]')?.dataset.nodeId==={json.dumps(right)};",
            "plain click collapses to single member",
        )
        assert selected_count() == 1 and not frame_visible()

        # 框内卡片间空白缝隙轻点清空多选
        select_pair()
        gap = automation.eval(
            f"const l=document.querySelector('[data-id=\"{left}\"]').getBoundingClientRect(),"
            f"m=document.querySelector('[data-id=\"{middle}\"]').getBoundingClientRect();"
            "const x=(l.right+m.left)/2,y=Math.min(l.top,m.top)+24,hit=document.elementFromPoint(x,y);"
            "return {x,y,hit:!!hit&&hit.classList.contains('canvas-multi-selection-hit')};"
        )
        assert gap["hit"], gap
        rd.click_point(automation, gap["x"], gap["y"])
        wait_for(
            automation,
            "return document.querySelectorAll('.react-flow__node.selected').length===0;",
            "gap click clears multi selection",
        )
        assert not frame_visible() and dock_node() is None

        # 无上层弹层时 Esc 清空多选
        select_pair()
        _ensure_keyboard_focus(automation, rd)
        rd.press_keycode(KEY_ESC)
        wait_for(
            automation,
            "return document.querySelectorAll('.react-flow__node.selected').length===0;",
            "escape clears multi selection",
        )
        assert not frame_visible()

        # 已选成员端口不再独立起拖：拖拽按整体移动处理，不产生新连线
        select_pair()
        before_edges = edge_count()
        member_start = automation.eval(
            f"const h=document.querySelector('[data-id=\"{left}\"] .react-flow__handle.source'),r=h.getBoundingClientRect();"
            "return {x:r.left+r.width/2,y:r.top+r.height/2};"
        )
        positions_before = _canvas_positions(automation, project, [left, right])
        rd.drag_pointer(
            automation,
            (member_start["x"], member_start["y"]),
            card_point(outside),
        )

        def group_moved() -> dict[str, tuple[float, float]] | None:
            positions = _canvas_positions(automation, project, [left, right])
            moved = all(
                abs(positions[node_id][0] - positions_before[node_id][0]) > 10
                for node_id in (left, right)
            )
            return positions if moved else None

        wait_until(group_moved, "member port drag moves the whole group", timeout=5.0, interval=0.05)
        time.sleep(0.3)
        assert edge_count() == before_edges, "member port drag must not create an independent edge"
        assert selected_count() == 2 and frame_visible()

        # 清理选中态，避免残留外框影响后续空白点判定
        blank = _blank_point(
            automation,
            float(automation.eval("return innerWidth-24;")),
            float(automation.eval("return innerHeight*0.5;")),
        )
        rd.click_point(automation, blank[0], blank[1])
        wait_for(
            automation,
            "return document.querySelectorAll('.react-flow__node.selected').length===0;",
            "cleanup selection",
        )
