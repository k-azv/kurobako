"""共享画布真实指针验证聚合输出口隐藏态磁吸连接（覆盖 CanvasConnection.tsx elementsFromPoint 命中栈）"""

from __future__ import annotations

import json
import time

from . import dom
from .harness import Automation, wait_for
from .remote_desktop import KEY_LEFTSHIFT, RemoteDesktopSession

TRIGGER = "[data-testid=canvas-connection-visibility-trigger]"
MENU = "[data-testid=canvas-connection-visibility-menu]"
ALL_ITEM = "[data-testid=canvas-connection-visibility-all]"
HIDDEN_ITEM = "[data-testid=canvas-connection-visibility-hidden]"


def _ensure_keyboard_focus(automation: Automation, rd: RemoteDesktopSession) -> None:
    for _ in range(3):
        if automation.eval("return document.hasFocus();"):
            return
        rd.press_tab()
        time.sleep(0.2)
    raise AssertionError("page never gained keyboard focus")


def _select_visibility(
    automation: Automation, rd: RemoteDesktopSession, item: str, label: str
) -> None:
    rd.click_selector(automation, TRIGGER)
    dom.wait_selector(automation, MENU, "connection visibility menu", visible=True)
    rd.click_selector(automation, item)
    dom.wait_selector(automation, MENU, "connection visibility menu close", absent=True)
    wait_for(
        automation,
        f"return document.querySelector({json.dumps(TRIGGER)})?.getAttribute('aria-label')==={json.dumps(label)};",
        f"connection visibility {label}",
    )


def _center(automation: Automation, selector: str) -> tuple[float, float]:
    rect = automation.eval(
        f"const r=document.querySelector({json.dumps(selector)})?.getBoundingClientRect();"
        f"if(!r)throw new Error('missing '+{json.dumps(selector)});"
        "return {x:r.left+r.width/2,y:r.top+r.height/2};"
    )
    return float(rect["x"]), float(rect["y"])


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
    time.sleep(0.08)


def verify_canvas_connection_feedback(
    automation: Automation, env: dict[str, str], project: str
) -> None:
    """在共享画布隐藏连线态下执行 1 次真实聚合输出口磁吸连接并校验最终节点引用"""
    if dom.exists(automation, "[data-testid=node-configuration-dock]"):
        dom.close_config(automation)

    existing = dom.mygo_call(automation, "Projects.GetCanvas", project)["nodes"]
    base_y = (
        max((float(e["y"]) + max(float(e["height"]), 180.0)) for e in existing) + 320.0
        if existing
        else 200.0
    )
    src_a = dom.add_node(automation, "image")
    src_b = dom.add_node(automation, "image")
    target = dom.add_node(automation, "image")
    dom.mygo_call(
        automation,
        "Projects.UpdateNodePositions",
        project,
        [
            {"id": src_a, "x": 160.0, "y": base_y, "z_index": 100},
            {"id": src_b, "x": 160.0, "y": base_y + 200.0, "z_index": 101},
            {"id": target, "x": 620.0, "y": base_y + 100.0, "z_index": 102},
        ],
    )
    dom.flush_pending(automation)
    target_vy = 180.0 - base_y
    dom.mygo_call(automation, "Projects.UpdateViewport", project, {"x": 0.0, "y": target_vy, "zoom": 1.0})
    wait_for(
        automation,
        "const w=document.querySelector('[data-testid=\"workspace\"]');"
        f"return Math.abs(Number(w.dataset.viewportX))<1&&Math.abs(Number(w.dataset.viewportY)-({target_vy}))<1"
        "&&Math.abs(Number(w.dataset.viewportZoom)-1)<0.01;",
        "connection feedback viewport ready",
    )
    for nid, (px, py) in ((src_a, (160.0, base_y)), (src_b, (160.0, base_y + 200.0)), (target, (620.0, base_y + 100.0))):
        wait_for(
            automation,
            f"const m=new DOMMatrixReadOnly(getComputedStyle(document.querySelector('[data-id=\"{nid}\"]')).transform);"
            f"return Math.abs(m.m41-{px})<0.5&&Math.abs(m.m42-{py})<0.5;",
            f"feedback node layout {nid}",
        )

    with RemoteDesktopSession(env) as rd:
        _ensure_keyboard_focus(automation, rd)
        _select_visibility(automation, rd, HIDDEN_ITEM, "连线显示：全部隐藏")
        wait_for(automation, "return document.querySelectorAll('.react-flow__edge').length===0;", "hidden edges baseline")
        dom.deselect_canvas(automation)

        a_pt = _center(automation, f'[data-id="{src_a}"] .node-main-card')
        b_pt = _center(automation, f'[data-id="{src_b}"] .node-main-card')
        rd.click_point(automation, a_pt[0], a_pt[1])
        dom.close_config(automation)
        automation.eval("window.dispatchEvent(new Event('blur'));return true;")
        time.sleep(0.05)
        rd.key_down(KEY_LEFTSHIFT)
        try:
            time.sleep(0.1)
            rd.click_point(automation, b_pt[0], b_pt[1])
        finally:
            time.sleep(0.1)
            rd.key_up(KEY_LEFTSHIFT)
        wait_for(
            automation,
            "return document.querySelectorAll('.react-flow__node.selected').length===2"
            "&&!!document.querySelector('[data-testid=canvas-aggregate-port]');",
            "aggregate members selected for magnetic snap",
        )

        # 拖至目标输入端口左侧 10px 磁吸热区，经过 elementsFromPoint 命中栈完成磁吸
        handle_pt = _center(automation, f'[data-id="{target}"] .target')
        magnetic_pt = (handle_pt[0] - 10.0, handle_pt[1])
        start = _center(automation, "[data-testid=canvas-aggregate-port]")
        rd.move_pointer(automation, start[0], start[1])
        rd.pointer_down()
        released = False
        try:
            _glide(automation, rd, start, magnetic_pt)
            wait_for(
                automation,
                "return document.querySelector('[data-testid=canvas-aggregate-pill]')?.dataset.snap==='true'"
                "&&document.querySelector('.canvas-aggregate-wire-path')?.dataset.snap==='true'"
                f"&&document.querySelector('[data-id=\"{target}\"] .node-main-card')?.dataset.connectionTarget==='true'"
                f"&&document.querySelector('[data-id=\"{target}\"] .target')?.dataset.connectionSnap==='true';",
                "aggregate magnetic snap state",
            )
            rd.pointer_up()
            released = True
        finally:
            if not released:
                rd.pointer_up()

        wait_for(
            automation,
            f"const refs=(await window.mygo.call('Nodes.GetNode',{json.dumps(target)})).node_references.map(r=>r.source_node_id).sort();"
            f"return JSON.stringify(refs)===JSON.stringify({json.dumps(sorted([src_a, src_b]))});",
            "aggregate magnetic snap committed backend references",
        )
        _select_visibility(automation, rd, ALL_ITEM, "连线显示：全部显示")
        wait_for(
            automation,
            f"return Boolean(document.querySelector('.react-flow__edge[data-id=\"{src_a}->{target}\"]')"
            f"&&document.querySelector('.react-flow__edge[data-id=\"{src_b}->{target}\"]'));",
            "all mode renders committed aggregate edges",
        )
        dom.deselect_canvas(automation)
        dom.flush_pending(automation)
