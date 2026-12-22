"""真实指针与键盘验证画布连线三态显示控制、隐藏边安全与 860×560 窄视口布局"""

from __future__ import annotations

import json
import os
from pathlib import Path
import time
from typing import Any

from . import dom
from .canvas_pointer import marquee_around
from .harness import (
    Automation,
    SuiteContext,
    isolated_desktop,
    launch_and_run,
    make_app_env,
    wait_for,
)
from .remote_desktop import (
    BTN_RIGHT,
    KEY_ESC,
    RemoteDesktopSession,
)

TRIGGER = "[data-testid=canvas-connection-visibility-trigger]"
MENU = "[data-testid=canvas-connection-visibility-menu]"
ALL_ITEM = "[data-testid=canvas-connection-visibility-all]"
HIDDEN_ITEM = "[data-testid=canvas-connection-visibility-hidden]"


def _rect_intersects(first: dict[str, float], second: dict[str, float]) -> bool:
    return (
        min(first["right"], second["right"]) - max(first["left"], second["left"]) > 0.5
        and min(first["bottom"], second["bottom"]) - max(first["top"], second["top"]) > 0.5
    )


def _ensure_keyboard_focus(automation: Automation, rd: RemoteDesktopSession) -> None:
    for _ in range(3):
        if automation.eval("return document.hasFocus();"):
            return
        rd.press_tab()
        time.sleep(0.2)
    raise AssertionError("page never gained keyboard focus")


def _layout_state(automation: Automation) -> dict[str, Any]:
    return automation.eval(
        "const rect=sel=>{const el=document.querySelector(sel);if(!el)return null;const r=el.getBoundingClientRect();"
        "return {left:r.left,top:r.top,right:r.right,bottom:r.bottom,width:r.width,height:r.height};};"
        "const hit=sel=>{const el=document.querySelector(sel);if(!el)return false;const r=el.getBoundingClientRect();"
        "const h=document.elementFromPoint(r.left+r.width/2,r.top+r.height/2);return Boolean(h&&(h===el||el.contains(h)));};"
        "return {width:innerWidth,height:innerHeight,"
        "docScrollWidth:document.documentElement.scrollWidth,bodyScrollWidth:document.body.scrollWidth,"
        "controls:rect('[data-testid=canvas-view-controls]'),trigger:rect('[data-testid=canvas-connection-visibility-trigger]'),"
        "settings:rect('[data-testid=workspace-settings-button]'),toolbar:rect('[data-testid=canvas-toolbar]'),"
        "hit:{trigger:hit('[data-testid=canvas-connection-visibility-trigger]'),"
        "settings:hit('[data-testid=workspace-settings-button]'),"
        "toolbarAdd:hit('[data-testid=toolbar-add]'),"
        "toolSelect:hit('[data-testid=canvas-tool-select]'),"
        "zoomFit:hit('[data-testid=zoom-fit]')}};"
    )


def _trigger_state(automation: Automation) -> dict[str, Any]:
    return automation.eval(
        "const t=document.querySelector('[data-testid=canvas-connection-visibility-trigger]');"
        "if(!t)throw new Error('missing connection visibility trigger');"
        "const r=t.getBoundingClientRect(),icon=t.querySelector('svg');"
        "return {aria:t.getAttribute('aria-label')??'',className:String(t.className),"
        "icon:String(icon?.getAttribute('class')??''),width:r.width,height:r.height};"
    )


def _menu_state(automation: Automation) -> dict[str, Any]:
    value = automation.eval(
        "const m=document.querySelector('[data-testid=canvas-connection-visibility-menu]');"
        "if(!m)return null;"
        "const r=m.getBoundingClientRect();"
        "const items=[...m.querySelectorAll('[role=menuitemradio]')].map(el=>{"
        "const ir=el.getBoundingClientRect();"
        "return {id:el.getAttribute('data-testid')??'',text:(el.textContent??'').trim(),"
        "checked:el.getAttribute('aria-checked'),"
        "hasCheck:!!el.querySelector('.ui-menu-radio-check svg'),"
        "left:ir.left,right:ir.right,top:ir.top,bottom:ir.bottom,"
        "scrollWidth:el.scrollWidth,clientWidth:el.clientWidth};});"
        "return {role:m.getAttribute('role')??'',aria:m.getAttribute('aria-label')??'',"
        "left:r.left,top:r.top,right:r.right,bottom:r.bottom,width:r.width,height:r.height,"
        "scrollWidth:m.scrollWidth,clientWidth:m.clientWidth,items};"
    )
    if value is None:
        raise AssertionError("connection visibility menu is not open")
    return value


def _edge_point(automation: Automation, edge_id: str, source: str, target: str) -> tuple[float, float]:
    point = automation.eval(
        f"const edgeId={json.dumps(edge_id)};"
        "const edge=document.querySelector('.react-flow__edge[data-id=\"'+edgeId+'\"]');"
        "if(!edge)throw new Error('missing edge '+edgeId);"
        "const path=edge.querySelector('.react-flow__edge-path');"
        "if(path&&typeof path.getTotalLength==='function'){"
        "const total=path.getTotalLength(),m=path.getScreenCTM();"
        "if(m&&total>0){"
        "for(const f of [0.5,0.4,0.6,0.3,0.7,0.2,0.8]){"
        "const p=path.getPointAtLength(total*f),x=m.a*p.x+m.c*p.y+m.e,y=m.b*p.x+m.d*p.y+m.f;"
        "const hit=document.elementFromPoint(x,y);"
        "if(hit&&hit.closest('.react-flow__edge[data-id=\"'+edgeId+'\"]'))return {x,y};}"
        "}}"
        f"const s=document.querySelector('[data-id=\"{source}\"] .source').getBoundingClientRect();"
        f"const t=document.querySelector('[data-id=\"{target}\"] .target').getBoundingClientRect();"
        "return {x:(s.left+s.width/2+t.left+t.width/2)/2,y:(s.top+s.height/2+t.top+t.height/2)/2};"
    )
    return float(point["x"]), float(point["y"])


def _pane_hit(automation: Automation, point: tuple[float, float]) -> dict[str, Any]:
    return automation.eval(
        f"const x={float(point[0])},y={float(point[1])};"
        "const h=document.elementFromPoint(x,y);"
        "return {onPane:!!h?.closest('.react-flow__pane'),edge:!!h?.closest('.react-flow__edge'),"
        "node:!!h?.closest('.react-flow__node'),"
        "overlay:!!h?.closest('[data-testid=canvas-view-controls],[role=menu],[data-testid=canvas-context-menu]'),"
        "tag:h?.tagName??'',cls:String(h?.className??'').slice(0,80)};"
    )


def _hold_fixture(automation: Automation, project: str, left: str, right: str) -> None:
    dom.mygo_call(
        automation,
        "Projects.UpdateNodePositions",
        project,
        [
            {"id": left, "x": 110, "y": 170, "z_index": 20},
            {"id": right, "x": 470, "y": 170, "z_index": 21},
        ],
    )
    dom.flush_pending(automation)
    for node_id, x, y in ((left, 110, 170), (right, 470, 170)):
        wait_for(
            automation,
            f"const m=new DOMMatrixReadOnly(getComputedStyle(document.querySelector('[data-id=\"{node_id}\"]')).transform);"
            f"return Math.abs(m.m41-{x})<0.5&&Math.abs(m.m42-{y})<0.5;",
            f"connection visibility node layout {node_id}",
        )
    dom.click(automation, "[data-testid=zoom-level]")
    wait_for(
        automation,
        "return Math.abs(Number(document.querySelector('[data-testid=\"workspace\"]').dataset.viewportZoom)-1)<0.01;",
        "connection visibility zoom 100%",
    )
    time.sleep(0.2)


def _run_connection_visibility_flow(automation: Automation, env: dict[str, str]) -> None:
    project = dom.create_project(automation, f"Connection Visibility {time.strftime('%H%M%S')}")
    dom.wait_selector(automation, "[data-testid=toolbar-add]", "canvas toolbar ready")
    left = dom.add_node(automation, "image")
    right = dom.add_node(automation, "image")
    _hold_fixture(automation, project, left, right)
    dom.connect_nodes(automation, left, right)
    edge_id = f"{left}->{right}"
    wait_for(
        automation,
        f"if(!document.querySelector('.react-flow__edge[data-id=\"{edge_id}\"]'))return false;"
        f"const n=await window.mygo.call('Nodes.GetNode',{json.dumps(right)});"
        f"return n.node_references.length===1&&n.node_references[0].source_node_id==={json.dumps(left)};",
        "connection visibility fixture edge",
    )
    dom.deselect_canvas(automation)
    wait_for(
        automation,
        "return document.querySelectorAll('.react-flow__node.selected').length===0;",
        "clean selection before visibility checks",
    )
    time.sleep(0.25)
    references_before = dom.get_node(automation, right)["node_references"]
    edges_before = dom.canvas_edges(automation)
    assert edge_id in edges_before, edges_before
    edge_point = _edge_point(automation, edge_id, left, right)
    visible_hit = _pane_hit(automation, edge_point)
    assert visible_hit["edge"] and not visible_hit["node"], visible_hit

    layout = _layout_state(automation)
    assert layout["width"] == 860 and layout["height"] == 560, layout
    assert layout["docScrollWidth"] <= layout["width"] + 1, layout
    assert layout["bodyScrollWidth"] <= layout["width"] + 1, layout
    for key in ("controls", "trigger", "settings", "toolbar"):
        assert layout[key] is not None, (key, layout)
    assert not _rect_intersects(layout["controls"], layout["settings"]), layout
    assert not _rect_intersects(layout["toolbar"], layout["controls"]), layout
    assert not _rect_intersects(layout["toolbar"], layout["settings"]), layout
    assert layout["controls"]["bottom"] <= layout["height"] - 8, layout
    trigger_rect = layout["trigger"]
    assert abs(trigger_rect["width"] - 30) < 1.5 and abs(trigger_rect["height"] - 30) < 1.5, trigger_rect
    controls_rect = layout["controls"]
    assert (
        trigger_rect["left"] >= controls_rect["left"]
        and trigger_rect["right"] <= controls_rect["right"]
        and trigger_rect["top"] >= controls_rect["top"]
        and trigger_rect["bottom"] <= controls_rect["bottom"]
    ), (trigger_rect, controls_rect)
    assert all(layout["hit"].values()), layout["hit"]

    initial_trigger = _trigger_state(automation)
    assert initial_trigger["aria"] == "连线显示：全部显示", initial_trigger
    assert "bg-transparent" in initial_trigger["className"], initial_trigger
    assert "kubai-icon-link" in initial_trigger["icon"], initial_trigger
    tooltip = dom.read_tooltip(
        automation,
        TRIGGER,
        "connection visibility trigger tooltip",
        expected="连线显示：全部显示",
    )
    assert tooltip == "连线显示：全部显示", tooltip

    with RemoteDesktopSession(env) as rd:
        _ensure_keyboard_focus(automation, rd)
        rd.click_point(automation, edge_point[0], edge_point[1])
        wait_for(
            automation,
            f"return !!document.querySelector('.react-flow__edge.selected[data-id=\"{edge_id}\"]');",
            "visible edge selected by trusted pointer",
        )

        rd.click_selector(automation, TRIGGER)
        dom.wait_selector(automation, MENU, "connection visibility menu open", visible=True)
        time.sleep(0.15)
        assert not dom.exists(automation, ".ui-tooltip-popup"), "tooltip must close when menu opens"
        menu = _menu_state(automation)
        assert menu["role"] == "menu", menu
        assert menu["aria"] == "连线显示：全部显示", menu
        assert menu["scrollWidth"] <= menu["clientWidth"] + 1, menu
        assert menu["left"] >= -0.5 and menu["right"] <= layout["width"] + 0.5, menu
        assert menu["top"] >= -0.5 and menu["bottom"] <= layout["height"] + 0.5, menu
        assert menu["bottom"] <= trigger_rect["top"] - 4, (menu, trigger_rect)
        assert not _rect_intersects(menu, layout["settings"]), (menu, layout["settings"])
        assert not _rect_intersects(menu, layout["toolbar"]), (menu, layout["toolbar"])
        items = menu["items"]
        assert [item["id"] for item in items] == [
            "canvas-connection-visibility-all",
            "canvas-connection-visibility-focused",
            "canvas-connection-visibility-hidden",
        ], items
        assert [item["text"] for item in items] == ["全部显示", "仅当前节点", "全部隐藏"], items
        assert [item["checked"] for item in items] == ["true", "false", "false"], items
        assert [item["hasCheck"] for item in items] == [True, False, False], items
        for item in items:
            assert item["left"] >= menu["left"] - 0.5 and item["right"] <= menu["right"] + 0.5, item
            assert item["scrollWidth"] <= item["clientWidth"] + 1, item

        rd.click_selector(automation, HIDDEN_ITEM)
        dom.wait_selector(automation, MENU, "connection visibility menu close", absent=True)
        wait_for(
            automation,
            "const t=document.querySelector('[data-testid=canvas-connection-visibility-trigger]');"
            "return t?.getAttribute('aria-label')==='连线显示：全部隐藏';",
            "hidden mode trigger label",
        )
        hidden_trigger = _trigger_state(automation)
        assert "bg-interactive-strong" in hidden_trigger["className"], hidden_trigger
        assert "kubai-icon-eye-off" in hidden_trigger["icon"], hidden_trigger
        wait_for(
            automation,
            "return document.querySelectorAll('.react-flow__edge').length===0"
            "&&document.querySelectorAll('.react-flow__edge.selected').length===0;",
            "all edges hidden and edge selection cleared",
        )
        assert dom.get_node(automation, right)["node_references"] == references_before

        # 隐藏态下原连线路径的命中落到画布，右键打开画布空白菜单而不是连线菜单
        hit = _pane_hit(automation, edge_point)
        assert hit["onPane"] and not hit["edge"] and not hit["node"] and not hit["overlay"], hit
        rd.click_point(automation, edge_point[0], edge_point[1], button=BTN_RIGHT)
        dom.wait_selector(
            automation, "[data-testid=canvas-context-menu]", "hidden edge path pane context menu", visible=True
        )
        assert not dom.exists(automation, "[data-testid=edge-context-menu]"), "edge menu must not open on hidden edge"
        _ensure_keyboard_focus(automation, rd)
        rd.press_keycode(KEY_ESC)
        wait_for(
            automation,
            "return !document.querySelector('[data-testid=canvas-context-menu]')"
            "&&!document.querySelector('.ui-menu-popup');",
            "hidden edge path pane menu closed",
        )

        # 选中节点后点击隐藏连线原路径：穿透到画布清空节点选区并收起生成面板
        card_point = automation.eval(
            f"const r=document.querySelector('[data-id=\"{left}\"] .node-main-card').getBoundingClientRect();"
            "return {x:r.left+r.width/2,y:r.top+r.height/2};"
        )
        rd.click_point(automation, card_point["x"], card_point["y"])
        wait_for(
            automation,
            "return document.querySelectorAll('.react-flow__node.selected').length===1;",
            "fixture node selected before pass-through click",
        )
        assert _pane_hit(automation, edge_point)["onPane"], "hidden edge path must stay uncovered by node overlays"
        rd.click_point(automation, edge_point[0], edge_point[1])
        wait_for(
            automation,
            "return document.querySelectorAll('.react-flow__node.selected').length===0"
            "&&!document.querySelector('[data-testid=node-configuration-dock]');",
            "trusted click on hidden edge clears node selection",
        )
        assert not dom.exists(automation, "[data-testid=edge-context-menu]")
        assert not dom.exists(automation, "[data-testid=node-context-menu]")

        # 真实 Tab 遍历不把隐藏连线纳入焦点或选中
        _ensure_keyboard_focus(automation, rd)
        automation.eval("document.querySelector('.ticket-canvas').focus();return true;")
        visited: list[str] = []
        for _ in range(14):
            rd.press_tab()
            time.sleep(0.03)
            focused = automation.eval(
                "const a=document.activeElement;"
                "return {edge:!!a?.closest?.('.react-flow__edge'),tag:a?.tagName??'',"
                "testid:a?.getAttribute?.('data-testid')??''};"
            )
            assert not focused["edge"], focused
            visited.append(f"{focused['tag']}:{focused['testid']}")
        assert any(entry.startswith("BUTTON:") for entry in visited), visited
        assert dom.count(automation, ".react-flow__edge") == 0
        assert dom.count(automation, ".react-flow__edge.selected") == 0

        # 隐藏态真实拉框多选只选中节点，不选中隐藏连线
        dom.deselect_canvas(automation)
        wait_for(
            automation,
            "return document.querySelectorAll('.react-flow__node.selected').length===0;",
            "selection cleared before hidden marquee",
        )
        marquee_around(automation, env, [left, right], rd=rd)
        wait_for(
            automation,
            "return document.querySelectorAll('.react-flow__node.selected').length===2;",
            "hidden marquee selects fixture nodes",
        )
        assert dom.count(automation, ".react-flow__edge") == 0
        assert dom.count(automation, ".react-flow__edge.selected") == 0

        # 切回全部显示：连线恢复、节点选区保留、无边被残留选中且底层引用完好
        rd.click_selector(automation, TRIGGER)
        dom.wait_selector(automation, MENU, "connection visibility menu reopen", visible=True)
        reopened = _menu_state(automation)
        assert [item["checked"] for item in reopened["items"]] == ["false", "false", "true"], reopened
        rd.click_selector(automation, ALL_ITEM)
        dom.wait_selector(automation, MENU, "connection visibility menu close after all", absent=True)
        wait_for(
            automation,
            "const t=document.querySelector('[data-testid=canvas-connection-visibility-trigger]');"
            "const icon=t?.querySelector('svg');"
            "return t?.getAttribute('aria-label')==='连线显示：全部显示'"
            "&&String(icon?.getAttribute('class')??'').includes('kubai-icon-link');",
            "all mode trigger restored",
        )
        restored_trigger = _trigger_state(automation)
        assert "bg-transparent" in restored_trigger["className"], restored_trigger
        restored_edges = dom.canvas_edges(automation)
        assert sorted(restored_edges) == sorted(edges_before), (restored_edges, edges_before)
        wait_for(
            automation,
            "return document.querySelectorAll('.react-flow__edge.selected').length===0"
            "&&document.querySelectorAll('.react-flow__node.selected').length===2;",
            "all mode keeps node selection with no selected edges",
        )
        assert dom.get_node(automation, right)["node_references"] == references_before
        assert dom.get_node(automation, left)["node_references"] == []
        dom.flush_pending(automation)
        automation.menu("文件", "退出 Kurobako")


def verify_canvas_connection_visibility(ctx: SuiteContext) -> None:
    with ctx.make_temp_dir(prefix="kb-connection-visibility-") as temp:
        temp_path = Path(temp)
        socket_path = temp_path / "automation.sock"
        env = make_app_env(
            os.environ.copy(),
            temp_path / "config",
            temp_path / "data",
            socket_path,
            extra=ctx.extra_env,
        )
        with isolated_desktop(temp_path, env, content_size="860x560"):
            launch_and_run(
                ctx.app,
                env,
                socket_path,
                temp_path / "connection-visibility.log",
                lambda automation, _w, _p: _run_connection_visibility_flow(automation, env),
            )
