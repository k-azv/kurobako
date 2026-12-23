"""真实指针验证画布拖线反馈、取消边界与成线回显（含减弱动态效果）"""

from __future__ import annotations

import json
import os
from pathlib import Path
import time
from typing import Any

from . import dom
from .harness import (
    Automation,
    SuiteContext,
    isolated_desktop,
    launch_and_run,
    make_app_env,
    wait_for,
)
from .remote_desktop import (
    KEY_LEFTSHIFT,
    RemoteDesktopSession,
    configure_reduced_motion,
)

TRIGGER = "[data-testid=canvas-connection-visibility-trigger]"
MENU = "[data-testid=canvas-connection-visibility-menu]"
ALL_ITEM = "[data-testid=canvas-connection-visibility-all]"
HIDDEN_ITEM = "[data-testid=canvas-connection-visibility-hidden]"
FEEDBACK_CLASS = "is-connection-feedback"
RECENT_CLASS = "is-recently-created"
FADING_CLASS = "is-recently-created-fading"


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


def _rect(automation: Automation, selector: str) -> dict[str, float]:
    return automation.eval(
        f"const r=document.querySelector({json.dumps(selector)})?.getBoundingClientRect();"
        "if(!r)throw new Error('missing '+selector);"
        "return {left:r.left,top:r.top,right:r.right,bottom:r.bottom,width:r.width,height:r.height};"
    )


def _center(automation: Automation, selector: str) -> tuple[float, float]:
    rect = _rect(automation, selector)
    return rect["left"] + rect["width"] / 2, rect["top"] + rect["height"] / 2


def _magnetic_point(automation: Automation, node_id: str) -> tuple[float, float]:
    handle = _center(automation, f'[data-id="{node_id}"] .target')
    return handle[0] - 10.0, handle[1]


def _glide(
    automation: Automation,
    rd: RemoteDesktopSession,
    start: tuple[float, float],
    end: tuple[float, float],
    *,
    steps: int = 10,
) -> None:
    for step in range(1, steps + 1):
        fraction = step / steps
        rd.move_pointer(
            automation,
            start[0] + (end[0] - start[0]) * fraction,
            start[1] + (end[1] - start[1]) * fraction,
        )
        time.sleep(0.02)
    time.sleep(0.1)


def _edge_ids(automation: Automation, selector: str = ".react-flow__edge") -> list[str]:
    return automation.eval(
        f"return [...document.querySelectorAll({json.dumps(selector)})]"
        ".map(el=>el.getAttribute('data-id')??'').sort();"
    )


def _feedback_edge_ids(automation: Automation) -> list[str]:
    return _edge_ids(automation, f".react-flow__edge.{FEEDBACK_CLASS}")


def _assert_feedback_edges(automation: Automation, expected: list[str]) -> None:
    actual = _feedback_edge_ids(automation)
    assert actual == sorted(expected), (actual, expected)
    for edge_id in expected:
        state = automation.eval(
            f"const edge=document.querySelector('.react-flow__edge[data-id=\"{edge_id}\"]'),"
            "path=edge?.querySelector('.react-flow__edge-path');"
            "if(!edge||!path)return null;"
            "return {edge:getComputedStyle(edge).pointerEvents,path:getComputedStyle(path).pointerEvents};"
        )
        assert state == {"edge": "none", "path": "none"}, (edge_id, state)


def _snap_state(automation: Automation, highlight_node: str, handle_type: str) -> dict[str, Any]:
    return automation.eval(
        f"const c=document.querySelector('[data-id=\"{highlight_node}\"] .node-main-card'),"
        f"h=document.querySelector('[data-id=\"{highlight_node}\"] .{handle_type}'),"
        "p=document.querySelector('.canvas-connection-preview');"
        "if(!c||!h||!p)return {preview:false};"
        "const hs=getComputedStyle(h),rim=getComputedStyle(c,'::after');"
        "const hr=h.getBoundingClientRect(),pt=p.getPointAtLength(p.getTotalLength()),m=p.getScreenCTM();"
        "const dist=m?Math.hypot((m.a*pt.x+m.c*pt.y+m.e)-(hr.left+hr.width/2),"
        "(m.b*pt.x+m.d*pt.y+m.f)-(hr.top+hr.height/2)):999;"
        "return {preview:true,snap:p.dataset.snap==='true',"
        "cardTarget:c.dataset.connectionTarget==='true',"
        "handleSnap:h.dataset.connectionSnap==='true',"
        "handleBg:hs.backgroundColor,rimInset:rim.boxShadow.includes('inset'),"
        "rimPointer:rim.pointerEvents,dist};"
    )


def _assert_snap_state(state: dict[str, Any], label: str) -> None:
    assert state.get("preview") and state.get("snap"), (label, state)
    assert state.get("cardTarget") and state.get("handleSnap"), (label, state)
    assert state.get("handleBg") == "rgb(244, 246, 250)", (label, state)
    assert state.get("rimInset") and state.get("rimPointer") == "none", (label, state)
    assert float(state.get("dist", 999)) <= 1.5, (label, state)


def _install_edge_probe(automation: Automation, edge_ids: list[str]) -> None:
    automation.eval(
        f"const ids={json.dumps(edge_ids)};"
        "const probe={edges:Object.fromEntries(ids.map(id=>[id,{seen:null,fadingAt:null,gone:null}]))};"
        "const check=()=>{for(const id of ids){const p=probe.edges[id];"
        "const el=document.querySelector('.react-flow__edge[data-id=\"'+id+'\"]');"
        "if(el){const recent=el.classList.contains('is-recently-created'),"
        "fading=el.classList.contains('is-recently-created-fading');"
        "if(recent||fading){if(p.seen===null)p.seen=performance.now();"
        "if(fading&&p.fadingAt===null)p.fadingAt=performance.now();}}"
        "else if(p.seen!==null&&p.gone===null){p.gone=performance.now();}}};"
        "const mo=new MutationObserver(check);"
        "window.__connectionFeedbackProbe={probe,mo};"
        "mo.observe(document.body,{subtree:true,childList:true,attributes:true,attributeFilter:['class']});"
        "check();return true;"
    )


def _wait_edge_probe_gone(automation: Automation, edge_ids: list[str], label: str) -> dict[str, Any]:
    condition = "const s=window.__connectionFeedbackProbe;return !!s&&" + "&&".join(
        f"s.probe.edges[{json.dumps(edge_id)}].gone!==null" for edge_id in edge_ids
    ) + ";"
    wait_for(automation, condition, label, timeout=4.0, interval=0.03)
    probe = automation.eval(
        "const s=window.__connectionFeedbackProbe;if(!s)return null;s.mo.disconnect();"
        "delete window.__connectionFeedbackProbe;return s.probe;"
    )
    assert probe is not None, label
    return probe


def _arrange_nodes(
    automation: Automation, project: str, placements: list[tuple[str, float, float, int]]
) -> None:
    dom.mygo_call(
        automation,
        "Projects.UpdateNodePositions",
        project,
        [{"id": nid, "x": x, "y": y, "z_index": z} for nid, x, y, z in placements],
    )
    dom.flush_pending(automation)
    for node_id, x, y, _z in placements:
        wait_for(
            automation,
            f"const m=new DOMMatrixReadOnly(getComputedStyle(document.querySelector('[data-id=\"{node_id}\"]')).transform);"
            f"return Math.abs(m.m41-{x})<0.5&&Math.abs(m.m42-{y})<0.5;",
            f"feedback node layout {node_id}",
        )


def _zoom_to_one(automation: Automation) -> None:
    dom.click(automation, "[data-testid=zoom-level]")
    wait_for(
        automation,
        "return Math.abs(Number(document.querySelector('[data-testid=\"workspace\"]').dataset.viewportZoom)-1)<0.01;",
        "feedback zoom 100%",
    )
    time.sleep(0.2)


def _deselect(automation: Automation) -> None:
    dom.deselect_canvas(automation)
    wait_for(
        automation,
        "return document.querySelectorAll('.react-flow__node.selected').length===0;",
        "selection cleared",
    )


def _drag_pointer_with_finally(
    automation: Automation,
    rd: RemoteDesktopSession,
    start: tuple[float, float],
    target: tuple[float, float],
    body: Any,
) -> None:
    rd.move_pointer(automation, start[0], start[1])
    rd.pointer_down()
    released = False
    try:
        _glide(automation, rd, start, target)
        body()
        rd.pointer_up()
        released = True
    finally:
        if not released:
            rd.pointer_up()


def _run_connection_feedback_flow(automation: Automation, env: dict[str, str]) -> None:
    project = dom.create_project(automation, f"Connection Feedback {time.strftime('%H%M%S')}")
    dom.wait_selector(automation, "[data-testid=toolbar-add]", "canvas toolbar ready")
    a = dom.add_node(automation, "image")
    b = dom.add_node(automation, "image")
    c = dom.add_node(automation, "image")
    e = dom.add_node(automation, "image")
    d = dom.add_node(automation, "image")
    _arrange_nodes(
        automation,
        project,
        [
            (a, 100, 150, 20),
            (b, 420, 150, 21),
            (c, 100, 400, 22),
            (e, 420, 400, 23),
            (d, 760, 280, 24),
        ],
    )
    _zoom_to_one(automation)
    dom.connect_nodes(automation, a, b)
    dom.wait_edges_and_refs(automation, 1, {b: 1}, check_config=False)
    dom.connect_nodes(automation, c, a)
    dom.wait_edges_and_refs(automation, 2, {a: 1, b: 1}, check_config=False)
    dom.connect_nodes(automation, e, d)
    dom.wait_edges_and_refs(automation, 3, {a: 1, b: 1, d: 1}, check_config=False)
    refs_before = {nid: dom.get_node(automation, nid)["node_references"] for nid in (a, b, c, d, e)}

    with RemoteDesktopSession(env) as rd:
        _ensure_keyboard_focus(automation, rd)
        _select_visibility(automation, rd, HIDDEN_ITEM, "连线显示：全部隐藏")
        wait_for(automation, "return document.querySelectorAll('.react-flow__edge').length===0;", "hidden edges")
        _deselect(automation)

        # 正向单节点拖线：显露起拖节点既有输入/输出连线、预览磁吸与目标高亮，松手后新边短暂回显收回
        target_point = _magnetic_point(automation, d)
        _install_edge_probe(automation, [f"{a}->{d}"])

        def forward_body() -> None:
            wait_for(
                automation,
                "const h=document.elementFromPoint("
                f"{target_point[0]},{target_point[1]});return !!h&&!h.closest('.react-flow__edge');",
                "forward magnetic point hit",
            )
            _assert_feedback_edges(automation, [f"{a}->{b}", f"{c}->{a}"])
            assert not dom.exists(automation, f'.react-flow__edge[data-id="{e}->{d}"]')
            _assert_snap_state(_snap_state(automation, d, "target"), "forward snap")

        _drag_pointer_with_finally(
            automation, rd, _center(automation, f'[data-id="{a}"] .source'), target_point, forward_body
        )
        forward_probe = _wait_edge_probe_gone(automation, [f"{a}->{d}"], "forward reveal retracted")
        forward = forward_probe["edges"][f"{a}->{d}"]
        assert forward["seen"] is not None and forward["fadingAt"] is not None and forward["gone"] is not None, forward
        assert float(forward["fadingAt"]) > float(forward["seen"]) and float(forward["gone"]) > float(forward["fadingAt"]), forward
        assert 1000 <= float(forward["fadingAt"]) - float(forward["seen"]) <= 1800, forward
        assert 80 <= float(forward["gone"]) - float(forward["fadingAt"]) <= 600, forward
        wait_for(automation, "return document.querySelectorAll('.react-flow__edge').length===0;", "hidden after forward")
        assert any(slot["source_node_id"] == a for slot in dom.get_node(automation, d)["node_references"])

        # 反向单节点拖线：从目标节点输入端口起拖，显露该节点既有直接连线并创建同向边
        reverse_start = _center(automation, f'[data-id="{e}"] .target')
        reverse_end = _center(automation, f'[data-id="{b}"] .node-main-card')
        _install_edge_probe(automation, [f"{b}->{e}"])

        def reverse_body() -> None:
            _assert_feedback_edges(automation, [f"{e}->{d}"])
            assert not dom.exists(automation, f'.react-flow__edge[data-id="{a}->{b}"]')
            _assert_snap_state(_snap_state(automation, b, "source"), "reverse snap")

        _drag_pointer_with_finally(automation, rd, reverse_start, reverse_end, reverse_body)
        reverse_probe = _wait_edge_probe_gone(automation, [f"{b}->{e}"], "reverse reveal retracted")
        reverse = reverse_probe["edges"][f"{b}->{e}"]
        assert reverse["seen"] is not None and reverse["fadingAt"] is not None and reverse["gone"] is not None, reverse
        wait_for(automation, "return document.querySelectorAll('.react-flow__edge').length===0;", "hidden after reverse")
        assert any(slot["source_node_id"] == b for slot in dom.get_node(automation, e)["node_references"])

        # 聚合输出口拖线：选区成员既有联系显露、+N 净增胶囊与磁吸，松手后新增边逐条短显收回
        _deselect(automation)
        b_point = _center(automation, f'[data-id="{b}"] .node-main-card')
        c_point = _center(automation, f'[data-id="{c}"] .node-main-card')
        rd.click_point(automation, b_point[0], b_point[1])
        wait_for(
            automation,
            "return document.querySelectorAll('.react-flow__node.selected').length===1;",
            "aggregate first member",
        )
        dom.close_config(automation)
        wait_for(
            automation,
            "return document.querySelectorAll('.react-flow__node.selected').length===1;",
            "aggregate first member selection retained",
        )
        automation.eval("window.dispatchEvent(new Event('blur'));return true;")
        time.sleep(0.05)
        rd.key_down(KEY_LEFTSHIFT)
        try:
            time.sleep(0.15)
            rd.click_point(automation, c_point[0], c_point[1])
        finally:
            time.sleep(0.1)
            rd.key_up(KEY_LEFTSHIFT)
        wait_for(
            automation,
            "return document.querySelectorAll('.react-flow__node.selected').length===2"
            "&&!!document.querySelector('[data-testid=canvas-aggregate-port]');",
            "aggregate members selected",
        )
        aggregate_target = _magnetic_point(automation, d)
        _install_edge_probe(automation, [f"{b}->{d}", f"{c}->{d}"])

        def aggregate_body() -> None:
            wait_for(
                automation,
                "return document.querySelector('[data-testid=canvas-aggregate-pill]')?.dataset.snap==='true';",
                "aggregate magnetic snap",
            )
            state = automation.eval(
                "const wire=document.querySelector('[data-testid=canvas-aggregate-wire]'),"
                "pill=document.querySelector('[data-testid=canvas-aggregate-pill]'),"
                "path=document.querySelector('.canvas-aggregate-wire-path');"
                "if(!wire||!pill||!path)return null;"
                "return {text:pill.textContent.trim(),pillSnap:pill.dataset.snap==='true',"
                "pathSnap:path.dataset.snap==='true',length:path.getTotalLength()};"
            )
            assert state is not None and state["text"] == "+2", state
            assert state["pillSnap"] and state["pathSnap"] and state["length"] > 1, state
            _assert_feedback_edges(automation, [f"{a}->{b}", f"{b}->{e}", f"{c}->{a}"])
            assert not dom.exists(automation, f'.react-flow__edge[data-id="{e}->{d}"]')
            assert not dom.exists(automation, f'.react-flow__edge[data-id="{a}->{d}"]')
            wait_for(
                automation,
                f"const card=document.querySelector('[data-id=\"{d}\"] .node-main-card'),"
                f"handle=document.querySelector('[data-id=\"{d}\"] .target');"
                "if(!card||!handle)return false;"
                "const hs=getComputedStyle(handle),rim=getComputedStyle(card,'::after');"
                "return card.dataset.connectionTarget==='true'"
                "&&handle.dataset.connectionSnap==='true'"
                "&&hs.backgroundColor==='rgb(244, 246, 250)'"
                "&&rim.boxShadow.includes('inset')&&rim.pointerEvents==='none';",
                "aggregate snap highlight settled",
            )
            highlight = automation.eval(
                f"const card=document.querySelector('[data-id=\"{d}\"] .node-main-card'),"
                f"handle=document.querySelector('[data-id=\"{d}\"] .target');"
                "if(!card||!handle)return null;"
                "const hs=getComputedStyle(handle),rim=getComputedStyle(card,'::after');"
                "return {cardTarget:card.dataset.connectionTarget==='true',"
                "handleSnap:handle.dataset.connectionSnap==='true',"
                "handleBg:hs.backgroundColor,rimInset:rim.boxShadow.includes('inset'),"
                "rimPointer:rim.pointerEvents};"
            )
            assert highlight == {
                "cardTarget": True,
                "handleSnap": True,
                "handleBg": "rgb(244, 246, 250)",
                "rimInset": True,
                "rimPointer": "none",
            }, highlight

        _drag_pointer_with_finally(
            automation,
            rd,
            _center(automation, "[data-testid=canvas-aggregate-port]"),
            aggregate_target,
            aggregate_body,
        )
        aggregate_probe = _wait_edge_probe_gone(
            automation, [f"{b}->{d}", f"{c}->{d}"], "aggregate reveals retracted"
        )
        for edge_id in (f"{b}->{d}", f"{c}->{d}"):
            entry = aggregate_probe["edges"][edge_id]
            assert entry["seen"] is not None and entry["fadingAt"] is not None and entry["gone"] is not None, (
                edge_id,
                entry,
            )
        wait_for(automation, "return document.querySelectorAll('.react-flow__edge').length===0;", "hidden after aggregate")
        assert dom.count(automation, ".react-flow__node.selected") == 2
        d_refs = {slot["source_node_id"] for slot in dom.get_node(automation, d)["node_references"]}
        assert d_refs == {e, a, b, c}, d_refs

        # 恢复全部显示：引用完好且新增连线以正常可交互边呈现
        _select_visibility(automation, rd, ALL_ITEM, "连线显示：全部显示")
        wait_for(automation, "return document.querySelectorAll('.react-flow__edge').length===7;", "all mode edges")
        expected_edges = sorted(
            [f"{a}->{b}", f"{c}->{a}", f"{e}->{d}", f"{a}->{d}", f"{b}->{e}", f"{b}->{d}", f"{c}->{d}"]
        )
        assert _edge_ids(automation) == expected_edges, (_edge_ids(automation), expected_edges)
        assert _feedback_edge_ids(automation) == []
        assert dom.count(automation, f".react-flow__edge.{RECENT_CLASS}") == 0
        final_refs = {nid: dom.get_node(automation, nid)["node_references"] for nid in (a, b, c, d, e)}
        assert final_refs[a] == refs_before[a], final_refs[a]
        assert final_refs[c] == refs_before[c], final_refs[c]
        assert len(final_refs[b]) == 1 and final_refs[b][0]["source_node_id"] == a
        assert len(final_refs[e]) == 1 and final_refs[e][0]["source_node_id"] == b
        dom.flush_pending(automation)
        automation.menu("文件", "退出 Kurobako")


def _run_reduced_motion_flow(automation: Automation, env: dict[str, str]) -> None:
    wait_for(
        automation,
        "return matchMedia('(prefers-reduced-motion: reduce)').matches===true;",
        "reduced motion media query",
    )
    project = dom.create_project(automation, f"Feedback Reduced {time.strftime('%H%M%S')}")
    dom.wait_selector(automation, "[data-testid=toolbar-add]", "canvas toolbar ready")
    left = dom.add_node(automation, "image")
    right = dom.add_node(automation, "image")
    _arrange_nodes(automation, project, [(left, 120, 180, 10), (right, 560, 180, 11)])
    _zoom_to_one(automation)
    with RemoteDesktopSession(env) as rd:
        _ensure_keyboard_focus(automation, rd)
        _select_visibility(automation, rd, HIDDEN_ITEM, "连线显示：全部隐藏")
        wait_for(automation, "return document.querySelectorAll('.react-flow__edge').length===0;", "hidden edges")
        _deselect(automation)
        target = _magnetic_point(automation, right)
        _install_edge_probe(automation, [f"{left}->{right}"])

        def body() -> None:
            wait_for(
                automation,
                "return document.querySelector('.canvas-connection-preview')?.dataset.snap==='true';",
                "reduced motion preview snap",
            )
            _assert_snap_state(_snap_state(automation, right, "target"), "reduced motion snap")

        _drag_pointer_with_finally(
            automation, rd, _center(automation, f'[data-id="{left}"] .source'), target, body
        )
        wait_for(
            automation,
            f"return !!document.querySelector('.react-flow__edge[data-id=\"{left}->{right}\"].{RECENT_CLASS}');",
            "reduced motion reveal visible",
        )
        time.sleep(0.9)
        still_holding = automation.eval(
            f"const el=document.querySelector('.react-flow__edge[data-id=\"{left}->{right}\"]');"
            "if(!el)return null;"
            "return {recent:el.classList.contains('is-recently-created'),"
            "fading:el.classList.contains('is-recently-created-fading'),"
            "transition:getComputedStyle(el).transitionDuration};"
        )
        assert still_holding is not None and still_holding["recent"] and not still_holding["fading"], still_holding
        probe = _wait_edge_probe_gone(automation, [f"{left}->{right}"], "reduced motion reveal retracted")
        entry = probe["edges"][f"{left}->{right}"]
        assert entry["seen"] is not None and entry["gone"] is not None, entry
        assert entry["fadingAt"] is None, entry
        duration = float(entry["gone"]) - float(entry["seen"])
        assert 1000 <= duration <= 1800, (duration, entry)
        wait_for(automation, "return document.querySelectorAll('.react-flow__edge').length===0;", "reduced hidden after")
        assert any(
            slot["source_node_id"] == left for slot in dom.get_node(automation, right)["node_references"]
        )
        _select_visibility(automation, rd, ALL_ITEM, "连线显示：全部显示")
        wait_for(
            automation,
            f"return !!document.querySelector('.react-flow__edge[data-id=\"{left}->{right}\"]');",
            "reduced motion normal edge restored",
        )
        assert _feedback_edge_ids(automation) == []
        assert dom.count(automation, f".react-flow__edge.{RECENT_CLASS}") == 0
        dom.flush_pending(automation)
        automation.menu("文件", "退出 Kurobako")


def verify_canvas_connection_feedback(ctx: SuiteContext) -> None:
    with ctx.make_temp_dir(prefix="kb-connection-feedback-") as temp:
        temp_path = Path(temp)
        socket_path = temp_path / "automation.sock"
        env = make_app_env(
            os.environ.copy(),
            temp_path / "config",
            temp_path / "data",
            socket_path,
            extra=ctx.extra_env,
        )
        with isolated_desktop(temp_path, env, content_size="1120x740"):
            launch_and_run(
                ctx.app,
                env,
                socket_path,
                temp_path / "connection-feedback.log",
                lambda automation, _w, _p: _run_connection_feedback_flow(automation, env),
            )
    with ctx.make_temp_dir(prefix="kb-connection-feedback-reduced-") as temp:
        temp_path = Path(temp)
        socket_path = temp_path / "automation.sock"
        env = make_app_env(
            os.environ.copy(),
            temp_path / "config",
            temp_path / "data",
            socket_path,
            extra=ctx.extra_env,
        )
        with isolated_desktop(
            temp_path,
            env,
            prepare_environment=configure_reduced_motion,
            content_size="960x600",
        ):
            launch_and_run(
                ctx.app,
                env,
                socket_path,
                temp_path / "connection-feedback-reduced.log",
                lambda automation, _w, _p: _run_reduced_motion_flow(automation, env),
            )
