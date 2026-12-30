"""画布可信指针交互验收：真实 evdev 框选与单次 Space 准模式平移"""

from __future__ import annotations

import json
import time

from . import dom
from .harness import Automation, wait_for
from .remote_desktop import KEY_SPACE, RemoteDesktopSession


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


def _ensure_keyboard_focus(automation: Automation, rd: RemoteDesktopSession) -> None:
    for _ in range(3):
        if automation.eval("return document.hasFocus();"):
            return
        rd.press_tab()
        time.sleep(0.2)
    raise AssertionError("page never gained keyboard focus")


def verify_canvas_tool_modes(
    automation: Automation,
    env: dict[str, str],
    image_a: str,
    image_b: str,
) -> None:
    """真实 evdev 指针与键盘验证框选多节点与 1 次 Space 准模式平移"""
    with RemoteDesktopSession(env) as rd:
        _ensure_keyboard_focus(automation, rd)
        blank = _blank_point(
            automation,
            float(automation.eval("return innerWidth-24;")),
            float(automation.eval("return innerHeight*0.5;")),
        )
        rd.click_point(automation, blank[0], blank[1])
        wait_for(
            automation,
            "return document.querySelectorAll('.react-flow__node.selected').length===0"
            "&&!document.querySelector('[data-multi-selected=\"true\"]');",
            "tool modes cleanup multi-selection",
        )
        rd.click_selector(automation, "[data-testid=zoom-fit]")
        time.sleep(0.35)

        assert automation.eval("return document.querySelector('.ticket-canvas').dataset.canvasTool;") == "select"
        marquee_around(automation, env, [image_a, image_b], rd=rd)
        wait_for(
            automation,
            "return document.querySelectorAll('.react-flow__node.selected').length===2"
            "&&!!document.querySelector('[data-testid=canvas-multi-selection]');",
            "evdev marquee selects two nodes",
        )
        assert not dom.exists(automation, "[data-testid=node-configuration-dock]")

        # 单次 Space 准模式：按住平移视口，松开恢复 select
        _ensure_keyboard_focus(automation, rd)
        automation.eval("document.querySelector('.ticket-canvas').focus();return true;")
        before_view = _viewport(automation)
        rd.key_down(KEY_SPACE)
        try:
            wait_for(
                automation,
                "return document.querySelector('.ticket-canvas').dataset.canvasTool==='hand';",
                "space quasimode hand active",
            )
            start = _blank_point(
                automation,
                float(automation.eval("return innerWidth*0.5;")),
                float(automation.eval("return innerHeight*0.6;")),
            )
            rd.drag_pointer(automation, start, (start[0] + 60.0, start[1] + 40.0), steps=6)
        finally:
            rd.key_up(KEY_SPACE)
        wait_for(
            automation,
            "return document.querySelector('.ticket-canvas').dataset.canvasTool==='select';",
            "space release returns to select",
        )
        after_view = _viewport(automation)
        assert abs(after_view[0] - before_view[0]) + abs(after_view[1] - before_view[1]) > 8, (
            before_view,
            after_view,
        )
        blank = _blank_point(
            automation,
            float(automation.eval("return innerWidth-24;")),
            float(automation.eval("return innerHeight*0.5;")),
        )
        rd.click_point(automation, blank[0], blank[1])
        wait_for(
            automation,
            "return document.querySelectorAll('.react-flow__node.selected').length===0"
            "&&!document.querySelector('[data-multi-selected=\"true\"]');",
            "tool modes cleanup multi-selection",
        )
