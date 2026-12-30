"""共享画布真实指针验证多选聚合输出口拖线至空白创建并按空间顺序连接新节点"""

from __future__ import annotations

import json
import time

from .canvas_pointer import marquee_around
from .dom import (
    add_node,
    canvas_edges,
    close_config,
    exists,
    flush_pending,
    get_config,
    get_node,
    mygo_call,
    node_ids,
    wait_selector,
)
from .harness import Automation, wait_for
from .remote_desktop import RemoteDesktopSession


def _ensure_keyboard_focus(automation: Automation, rd: RemoteDesktopSession) -> None:
    for _ in range(3):
        if automation.eval("return document.hasFocus();"):
            return
        rd.press_tab()
        time.sleep(0.2)
    raise AssertionError("page never gained keyboard focus")


def _center(automation: Automation, selector: str) -> tuple[float, float]:
    rect = automation.eval(
        f"const r=document.querySelector({json.dumps(selector)})?.getBoundingClientRect();"
        f"if(!r)throw new Error('missing '+{json.dumps(selector)});"
        "return {x:r.left+r.width/2,y:r.top+r.height/2};"
    )
    return float(rect["x"]), float(rect["y"])


def _drag_to(
    automation: Automation,
    rd: RemoteDesktopSession,
    start: tuple[float, float],
    end: tuple[float, float],
    *,
    steps: int = 10,
) -> None:
    rd.move_pointer(automation, start[0], start[1])
    rd.pointer_down()
    released = False
    try:
        for step in range(1, steps + 1):
            fraction = step / steps
            rd.move_pointer(
                automation,
                start[0] + (end[0] - start[0]) * fraction,
                start[1] + (end[1] - start[1]) * fraction,
            )
            time.sleep(0.02)
        time.sleep(0.08)
        rd.pointer_up()
        released = True
    finally:
        if not released:
            rd.pointer_up()


def _config_wire_sources(automation: Automation, node_id: str) -> list[str]:
    return [
        slot["source_node_id"]
        for slot in get_config(automation, node_id)["references"]
        if slot["kind"] == "node_reference"
    ]


def verify_canvas_wire_create(
    automation: Automation, env: dict[str, str], project: str
) -> None:
    """在共享画布中执行 1 次真实框选多节点 -> 聚合输出口拖至空白创建关联节点"""
    if exists(automation, "[data-testid=node-configuration-dock]"):
        close_config(automation)

    # 刻意先创建右侧节点，校验空间行聚类顺序不同于创建顺序
    r1_right = add_node(automation, "image")
    r1_left = add_node(automation, "image")
    r2 = add_node(automation, "image")
    existing_nodes = mygo_call(automation, "Projects.GetCanvas", project)["nodes"]
    base_y = (
        max(
            (entry["y"] + max(entry["height"], 180.0))
            for entry in existing_nodes
            if entry["node"]["id"] not in (r1_right, r1_left, r2)
        )
        + 320.0
    )
    mygo_call(
        automation,
        "Projects.UpdateNodePositions",
        project,
        [
            {"id": r1_left, "x": 140.0, "y": base_y, "z_index": 90},
            {"id": r1_right, "x": 440.0, "y": base_y, "z_index": 91},
            {"id": r2, "x": 140.0, "y": base_y + 210.0, "z_index": 92},
        ],
    )
    flush_pending(automation)
    target_vy = 140.0 - base_y
    mygo_call(automation, "Projects.UpdateViewport", project, {"x": 0.0, "y": target_vy, "zoom": 1.0})
    wait_for(
        automation,
        "const w=document.querySelector('[data-testid=\"workspace\"]');"
        f"return Math.abs(Number(w.dataset.viewportX))<1&&Math.abs(Number(w.dataset.viewportY)-({target_vy}))<1"
        "&&Math.abs(Number(w.dataset.viewportZoom)-1)<0.01;",
        "wire create viewport positioned",
    )
    for nid, (px, py) in ((r1_left, (140.0, base_y)), (r1_right, (440.0, base_y)), (r2, (140.0, base_y + 210.0))):
        wait_for(
            automation,
            f"const m=new DOMMatrixReadOnly(getComputedStyle(document.querySelector('[data-id=\"{nid}\"]')).transform);"
            f"return Math.abs(m.m41-{px})<0.5&&Math.abs(m.m42-{py})<0.5;",
            f"wire create fixture layout {nid}",
        )

    with RemoteDesktopSession(env) as rd:
        _ensure_keyboard_focus(automation, rd)
        rd.click_point(automation, 860.0, 560.0)
        wait_for(
            automation,
            "return document.querySelectorAll('.react-flow__node.selected').length===0;",
            "clear selection before aggregate wire create",
        )
        marquee_around(automation, env, [r1_left, r1_right, r2], padding=10.0, rd=rd)
        wait_for(
            automation,
            "return document.querySelectorAll('.react-flow__node.selected').length===3"
            "&&!!document.querySelector('[data-testid=canvas-aggregate-port]');",
            "aggregate selection ready",
        )

        agg_drop = (860.0, 360.0)
        nodes_before_agg = set(node_ids(automation))
        _drag_to(automation, rd, _center(automation, "[data-testid=canvas-aggregate-port]"), agg_drop)
        wait_selector(automation, "[data-testid=wire-create-menu]", "aggregate wire create menu", visible=True)
        assert automation.eval("return document.querySelector('[data-testid=wire-create-preview]')?.dataset.mode;") == "aggregate"
        assert automation.eval("return document.querySelector('[data-testid=wire-create-preview-pill]')?.textContent?.trim();") == "3"

        rd.click_selector(automation, "[data-testid=wire-create-audio]")
        wait_for(
            automation,
            f"return document.querySelectorAll('.react-flow__node').length==={len(nodes_before_agg) + 1}"
            "&&!document.querySelector('[data-testid=wire-create-menu]')"
            "&&!document.querySelector('[data-testid=wire-create-preview]');",
            "aggregate wire create node mounted",
        )
        agg_id = next(iter(set(node_ids(automation)) - nodes_before_agg))
        expected_order = [r1_left, r1_right, r2]
        assert automation.eval("return [...document.querySelectorAll('.react-flow__node.selected')].map(n=>n.dataset.id);") == [agg_id]
        assert not exists(automation, "[data-testid=node-configuration-dock]")
        # node_references 查询按 source_node_id 字典序返回，空间行聚类顺序落在 node_config.references 槽位序中
        assert _config_wire_sources(automation, agg_id) == expected_order, (
            _config_wire_sources(automation, agg_id),
            expected_order,
        )
        assert sorted(ref["source_node_id"] for ref in get_node(automation, agg_id)["node_references"]) == sorted(expected_order)
        actual_port = _center(automation, f'[data-id="{agg_id}"] .react-flow__handle.target')
        assert abs(actual_port[0] - agg_drop[0]) <= 3.0 and abs(actual_port[1] - agg_drop[1]) <= 3.0, (
            agg_id,
            actual_port,
            agg_drop,
        )
        edges_now = set(canvas_edges(automation))
        for src in expected_order:
            assert f"{src}->{agg_id}" in edges_now, (src, agg_id, edges_now)
