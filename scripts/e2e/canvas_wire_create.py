"""真实无头桌面闭环：单节点与多选聚合输出口拖线至空白创建并连接、隐藏态回显与单步撤销重做"""

from __future__ import annotations

import json
import time
from typing import Any

from .canvas_pointer import marquee_around
from .dom import (
    add_node,
    canvas_edges,
    close_config,
    connect_nodes,
    exists,
    flush_pending,
    get_config,
    get_node,
    mygo_call,
    node_ids,
    wait_selector,
)
from .harness import Automation, wait_for
from .remote_desktop import KEY_Z, RemoteDesktopSession

VISIBILITY_TRIGGER = "[data-testid=canvas-connection-visibility-trigger]"
VISIBILITY_MENU = "[data-testid=canvas-connection-visibility-menu]"
HIDDEN_ITEM = "[data-testid=canvas-connection-visibility-hidden]"
ALL_ITEM = "[data-testid=canvas-connection-visibility-all]"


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
    rd.click_selector(automation, VISIBILITY_TRIGGER)
    wait_selector(automation, VISIBILITY_MENU, "wire create visibility menu", visible=True)
    rd.click_selector(automation, item)
    wait_selector(automation, VISIBILITY_MENU, "wire create visibility menu close", absent=True)
    wait_for(
        automation,
        f"return document.querySelector({json.dumps(VISIBILITY_TRIGGER)})?.getAttribute('aria-label')==={json.dumps(label)};",
        f"wire create visibility {label}",
    )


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
        time.sleep(0.1)
        rd.pointer_up()
        released = True
    finally:
        if not released:
            rd.pointer_up()


def _install_new_target_probe(
    automation: Automation, sources: list[str], excluded_targets: list[str]
) -> None:
    automation.eval(
        f"const sources=new Set({json.dumps(sources)});"
        f"const excluded=new Set({json.dumps(excluded_targets)});"
        "const probe={edges:{}};"
        "const check=()=>{for(const el of document.querySelectorAll('.react-flow__edge')){"
        "const id=el.getAttribute('data-id')??'',sep=id.indexOf('->');if(sep<0)continue;"
        "const src=id.slice(0,sep),dst=id.slice(sep+2);"
        "if(!sources.has(src)||excluded.has(dst))continue;"
        "const rec=probe.edges[id]??(probe.edges[id]={seen:null,fadingAt:null,gone:null});"
        "if(el.classList.contains('is-recently-created')&&rec.seen===null)rec.seen=performance.now();"
        "if(el.classList.contains('is-recently-created-fading')&&rec.fadingAt===null)rec.fadingAt=performance.now();}"
        "for(const [id,rec] of Object.entries(probe.edges)){"
        "if(rec.seen!==null&&rec.gone===null&&!document.querySelector('.react-flow__edge[data-id=\"'+id+'\"]'))rec.gone=performance.now();}};"
        "const mo=new MutationObserver(check);"
        "window.__wireCreateEchoProbe={probe,mo};"
        "mo.observe(document.body,{subtree:true,childList:true,attributes:true,attributeFilter:['class']});"
        "check();return true;"
    )


def _wait_echo_probe(
    automation: Automation, expected_edges: list[str], label: str
) -> dict[str, Any]:
    cond = (
        "const s=window.__wireCreateEchoProbe;return !!s&&"
        + "&&".join(
            f"s.probe.edges[{json.dumps(edge_id)}]?.gone!==null&&s.probe.edges[{json.dumps(edge_id)}]?.gone!==undefined"
            for edge_id in expected_edges
        )
        + ";"
    )
    wait_for(automation, cond, label, timeout=4.5, interval=0.03)
    probe = automation.eval(
        "const s=window.__wireCreateEchoProbe;if(!s)return null;s.mo.disconnect();"
        "delete window.__wireCreateEchoProbe;return s.probe;"
    )
    assert probe is not None, label
    for edge_id in expected_edges:
        entry = probe["edges"][edge_id]
        assert entry["seen"] is not None and entry["fadingAt"] is not None and entry["gone"] is not None, (
            edge_id,
            entry,
        )
    return probe


def _assert_feedback_edge(automation: Automation, edge_id: str) -> None:
    state = automation.eval(
        f"const el=document.querySelector('.react-flow__edge[data-id=\"{edge_id}\"]');"
        "const path=el?.querySelector('.react-flow__edge-path');"
        "if(!el||!path)return null;"
        "return {feedback:el.classList.contains('is-connection-feedback'),"
        "edgePE:getComputedStyle(el).pointerEvents,pathPE:getComputedStyle(path).pointerEvents};"
    )
    assert state == {"feedback": True, "edgePE": "none", "pathPE": "none"}, (edge_id, state)


def _arrange_fixture(
    automation: Automation, project: str, r1_right: str, r1_left: str, r2: str
) -> float:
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
        "return Math.abs(Number(w.dataset.viewportX))<1"
        f"&&Math.abs(Number(w.dataset.viewportY)-({target_vy}))<1"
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
    return base_y


def _config_wire_sources(automation: Automation, node_id: str) -> list[str]:
    return [
        slot["source_node_id"]
        for slot in get_config(automation, node_id)["references"]
        if slot["kind"] == "node_reference"
    ]


def _assert_left_port_aligned(
    automation: Automation, node_id: str, expected: tuple[float, float]
) -> None:
    actual = _center(automation, f'[data-id="{node_id}"] .react-flow__handle.target')
    assert abs(actual[0] - expected[0]) <= 3.0 and abs(actual[1] - expected[1]) <= 3.0, (
        node_id,
        actual,
        expected,
    )


def verify_canvas_wire_create(
    automation: Automation, env: dict[str, str], project: str
) -> None:
    """真实指针验证单节点与多选聚合输出口拖线至空白创建并连接、隐藏态回显与单步撤销重做"""
    if exists(automation, "[data-testid=node-configuration-dock]"):
        close_config(automation)

    # 刻意先创建右侧节点，确保空间行聚类顺序不同于创建顺序
    r1_right = add_node(automation, "image")
    r1_left = add_node(automation, "image")
    r2 = add_node(automation, "image")
    _arrange_fixture(automation, project, r1_right, r1_left, r2)
    connect_nodes(automation, r1_left, r1_right)
    base_edge = f"{r1_left}->{r1_right}"
    wait_for(
        automation,
        f"return !!document.querySelector('.react-flow__edge[data-id=\"{base_edge}\"]');",
        "wire create fixture edge",
    )

    with RemoteDesktopSession(env) as rd:
        _ensure_keyboard_focus(automation, rd)
        _select_visibility(automation, rd, HIDDEN_ITEM, "连线显示：全部隐藏")
        wait_for(
            automation,
            "return document.querySelectorAll('.react-flow__edge').length===0;",
            "wire create hidden baseline",
        )

        # 1. 单节点右侧输出口拖线到空白处创建图片节点
        single_drop = (860.0, 200.0)
        nodes_before_single = set(node_ids(automation))
        _install_new_target_probe(automation, [r1_right], list(nodes_before_single))
        _drag_to(automation, rd, _center(automation, f'[data-id="{r1_right}"] .source'), single_drop)
        wait_selector(automation, "[data-testid=wire-create-menu]", "single wire create menu", visible=True)
        assert automation.eval("return document.querySelector('[data-testid=wire-create-preview]')?.dataset.mode;") == "single"
        _assert_feedback_edge(automation, base_edge)

        rd.click_selector(automation, "[data-testid=wire-create-image]")
        wait_for(
            automation,
            f"return document.querySelectorAll('.react-flow__node').length==={len(nodes_before_single) + 1}"
            "&&!document.querySelector('[data-testid=wire-create-menu]')"
            "&&!document.querySelector('[data-testid=wire-create-preview]');",
            "single wire create node mounted",
        )
        single_id = next(iter(set(node_ids(automation)) - nodes_before_single))
        assert automation.eval("return [...document.querySelectorAll('.react-flow__node.selected')].map(n=>n.dataset.id);") == [single_id]
        assert not exists(automation, "[data-testid=node-configuration-dock]")
        assert [ref["source_node_id"] for ref in get_node(automation, single_id)["node_references"]] == [r1_right]
        _assert_left_port_aligned(automation, single_id, single_drop)
        _wait_echo_probe(automation, [f"{r1_right}->{single_id}"], "single wire create echo retracted")
        wait_for(automation, "return document.querySelectorAll('.react-flow__edge').length===0;", "hidden after single echo")

        _ensure_keyboard_focus(automation, rd)
        rd.press_keycode(KEY_Z, ctrl=True)
        wait_for(
            automation,
            f"return document.querySelectorAll('.react-flow__node').length==={len(nodes_before_single)};",
            "single wire create undo",
        )
        assert single_id not in node_ids(automation)
        rd.press_keycode(KEY_Z, ctrl=True, shift=True)
        wait_for(
            automation,
            f"return document.querySelectorAll('.react-flow__node').length==={len(nodes_before_single) + 1};",
            "single wire create redo",
        )
        assert [ref["source_node_id"] for ref in get_node(automation, single_id)["node_references"]] == [r1_right]

        # 2. 多选聚合输出口拖线到空白处创建音频节点（空间行聚类排序）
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

        agg_drop = (860.0, 440.0)
        nodes_before_agg = set(node_ids(automation))
        _install_new_target_probe(automation, [r1_left, r1_right, r2], list(nodes_before_agg))
        _drag_to(automation, rd, _center(automation, "[data-testid=canvas-aggregate-port]"), agg_drop)
        wait_selector(automation, "[data-testid=wire-create-menu]", "aggregate wire create menu", visible=True)
        assert automation.eval("return document.querySelector('[data-testid=wire-create-preview]')?.dataset.mode;") == "aggregate"
        assert automation.eval("return document.querySelector('[data-testid=wire-create-preview-pill]')?.textContent?.trim();") == "3"
        _assert_feedback_edge(automation, base_edge)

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
        assert not exists(automation, "[data-testid=canvas-aggregate-port]")
        assert not exists(automation, "[data-testid=node-configuration-dock]")
        # node_references 查询按 source_node_id 字典序返回，空间行聚类顺序权威落在 node_config.references 槽位序中
        assert _config_wire_sources(automation, agg_id) == expected_order, (
            _config_wire_sources(automation, agg_id),
            expected_order,
        )
        assert sorted(ref["source_node_id"] for ref in get_node(automation, agg_id)["node_references"]) == sorted(expected_order)
        _assert_left_port_aligned(automation, agg_id, agg_drop)
        agg_edges = [f"{src}->{agg_id}" for src in expected_order]
        _wait_echo_probe(automation, agg_edges, "aggregate wire create echo retracted")
        wait_for(automation, "return document.querySelectorAll('.react-flow__edge').length===0;", "hidden after aggregate echo")

        _ensure_keyboard_focus(automation, rd)
        rd.press_keycode(KEY_Z, ctrl=True)
        wait_for(
            automation,
            f"return document.querySelectorAll('.react-flow__node').length==={len(nodes_before_agg)};",
            "aggregate wire create undo",
        )
        assert agg_id not in node_ids(automation)
        rd.press_keycode(KEY_Z, ctrl=True, shift=True)
        wait_for(
            automation,
            f"return document.querySelectorAll('.react-flow__node').length==={len(nodes_before_agg) + 1};",
            "aggregate wire create redo",
        )
        assert _config_wire_sources(automation, agg_id) == expected_order, (
            _config_wire_sources(automation, agg_id),
            expected_order,
        )

        # 恢复全部显示并确认全部新增边以正常可交互边呈现
        _select_visibility(automation, rd, ALL_ITEM, "连线显示：全部显示")
        wait_for(
            automation,
            "return document.querySelectorAll('.react-flow__edge.is-connection-feedback').length===0"
            "&&document.querySelectorAll('.react-flow__edge.is-recently-created').length===0;",
            "all edges normal after wire create",
        )
        edges_now = set(canvas_edges(automation))
        for edge_id in [base_edge, f"{r1_right}->{single_id}", *agg_edges]:
            assert edge_id in edges_now, (edge_id, edges_now)
