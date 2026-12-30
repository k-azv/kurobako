"""画布编组核心桌面 E2E：Ctrl+G 建组、改名变色、整组移动、重启持久化与 Ctrl+Shift+G 解组"""

from __future__ import annotations

import json
import time
from typing import Any

from .canvas_pointer import marquee_around
from .dom import (
    add_node,
    close_config,
    double_click,
    exists,
    flush_pending,
    mygo_call,
    wait_selector,
)
from .harness import Automation, wait_for
from .remote_desktop import RemoteDesktopSession

_KEY_G = 34


def _ensure_canvas_focus(automation: Automation, rd: RemoteDesktopSession) -> None:
    for _ in range(3):
        if automation.eval("return document.hasFocus();"):
            return
        rd.press_tab()
        time.sleep(0.2)
    raise AssertionError("canvas window never gained keyboard focus")


def _groups_by_id(canvas: dict[str, Any]) -> dict[str, dict[str, Any]]:
    return {group["id"]: group for group in canvas.get("groups") or []}


def _canvas_entries_by_id(canvas: dict[str, Any]) -> dict[str, dict[str, Any]]:
    return {entry["node"]["id"]: entry for entry in canvas["nodes"]}


def _member_ids(canvas: dict[str, Any], group_id: str) -> list[str]:
    return sorted(
        entry["node"]["id"]
        for entry in canvas["nodes"]
        if (entry.get("group_id") or "") == group_id
    )


def _node_coords(canvas: dict[str, Any], ids: list[str]) -> dict[str, tuple[float, float]]:
    entries = _canvas_entries_by_id(canvas)
    return {nid: (float(entries[nid]["x"]), float(entries[nid]["y"])) for nid in ids}


def _center_viewport_on(
    automation: Automation, project: str, world_x: float, world_y: float, zoom: float, label: str
) -> None:
    flush_pending(automation)
    dims = automation.eval("return {w:innerWidth,h:innerHeight};")
    vx = float(dims["w"]) / 2.0 - world_x * zoom
    vy = float(dims["h"]) / 2.0 - world_y * zoom
    mygo_call(automation, "Projects.UpdateViewport", project, {"x": vx, "y": vy, "zoom": zoom})
    wait_for(
        automation,
        "const w=document.querySelector('[data-testid=\"workspace\"]');"
        f"return Math.abs(Number(w.dataset.viewportX)-({vx}))<1.5"
        f"&&Math.abs(Number(w.dataset.viewportY)-({vy}))<1.5"
        f"&&Math.abs(Number(w.dataset.viewportZoom)-({zoom}))<0.01;",
        label,
    )


def verify_canvas_groups(
    automation: Automation, env: dict[str, str], project: str
) -> dict[str, Any]:
    """画布编组核心链路：Ctrl+G 建组、改名/变色与拖拽背景整组移动"""
    if exists(automation, "[data-testid=node-configuration-dock]"):
        close_config(automation)

    existing = mygo_call(automation, "Projects.GetCanvas", project)["nodes"]
    base_y = (
        max((float(entry["y"]) + max(float(entry["height"]), 180.0)) for entry in existing) + 420.0
    )
    member_a = add_node(automation, "image")
    member_b = add_node(automation, "image")
    free_node = add_node(automation, "image")
    mygo_call(
        automation,
        "Projects.UpdateNodePositions",
        project,
        [
            {"id": member_a, "x": 180.0, "y": base_y, "z_index": 120},
            {"id": member_b, "x": 480.0, "y": base_y, "z_index": 121},
            {"id": free_node, "x": 860.0, "y": base_y, "z_index": 122},
        ],
    )
    flush_pending(automation)
    _center_viewport_on(automation, project, 630.0, base_y + 50.0, 1.0, "group fixture viewport")
    for nid, (px, py) in (
        (member_a, (180.0, base_y)),
        (member_b, (480.0, base_y)),
        (free_node, (860.0, base_y)),
    ):
        wait_for(
            automation,
            f"const el=document.querySelector('[data-id=\"{nid}\"]');if(!el)return false;"
            "const m=new DOMMatrixReadOnly(getComputedStyle(el).transform);"
            f"return Math.abs(m.m41-{px})<0.5&&Math.abs(m.m42-{py})<0.5;",
            f"group fixture node {nid}",
        )

    groups_before = set(_groups_by_id(mygo_call(automation, "Projects.GetCanvas", project)))
    with RemoteDesktopSession(env) as rd:
        _ensure_canvas_focus(automation, rd)
        blank = automation.eval(
            "for(const [fx,fy] of [[0.5,0.16],[0.82,0.16],[0.18,0.16],[0.5,0.82]]){"
            "const x=innerWidth*fx,y=innerHeight*fy,h=document.elementFromPoint(x,y);"
            "if(h&&h.classList.contains('react-flow__pane'))return {x,y};}"
            "throw new Error('no blank pane point for groups');"
        )
        rd.click_point(automation, float(blank["x"]), float(blank["y"]))
        wait_for(
            automation,
            "return document.querySelectorAll('.react-flow__node.selected').length===0;",
            "clean selection before grouping",
        )

        # 1. 框选两个节点按 Ctrl+G 创建编组
        marquee_around(automation, env, [member_a, member_b], rd=rd)
        wait_for(
            automation,
            "return document.querySelectorAll('.react-flow__node.selected').length===2;",
            "two nodes selected for grouping",
        )
        rd.press_keycode(_KEY_G, ctrl=True)
        wait_for(
            automation,
            f"const c=await window.mygo.call('Projects.GetCanvas',{json.dumps(project)});"
            f"return (c.groups||[]).length==={len(groups_before) + 1};",
            "group created via Ctrl+G",
        )
        canvas_after_create = mygo_call(automation, "Projects.GetCanvas", project)
        new_group_ids = sorted(set(_groups_by_id(canvas_after_create)) - groups_before)
        assert len(new_group_ids) == 1, new_group_ids
        group_id = new_group_ids[0]
        assert _member_ids(canvas_after_create, group_id) == sorted([member_a, member_b])
        wait_selector(
            automation,
            f'[data-testid="canvas-group-{group_id}"].is-selected',
            "created group selected",
        )

        # 2. 双击标题重命名为「镜头一」并切换色标为 sage
        double_click(automation, f'[data-testid="canvas-group-title-{group_id}"]')
        input_sel = f'[data-testid="canvas-group-title-input-{group_id}"]'
        wait_selector(automation, input_sel, "group title rename input", visible=True)
        automation.eval(
            f"const i=document.querySelector({json.dumps(input_sel)});i.focus();"
            "Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set.call(i,'镜头一');"
            "i.dispatchEvent(new InputEvent('input',{bubbles:true,inputType:'insertText',data:'镜头一'}));"
            "i.dispatchEvent(new KeyboardEvent('keydown',{key:'Enter',code:'Enter',keyCode:13,bubbles:true,cancelable:true}));"
            "return true;"
        )
        wait_for(
            automation,
            f"const c=await window.mygo.call('Projects.GetCanvas',{json.dumps(project)});"
            f"const g=(c.groups||[]).find(x=>x.id==={json.dumps(group_id)});"
            "return Boolean(g&&g.name==='镜头一'&&g.name_is_auto===false);",
            "group renamed persisted",
        )
        rd.click_selector(automation, f'[data-testid="canvas-group-color-trigger-{group_id}"]')
        wait_selector(
            automation,
            f'[data-testid="canvas-group-color-option-{group_id}-sage"]',
            "group color sage option",
            visible=True,
        )
        rd.click_selector(automation, f'[data-testid="canvas-group-color-option-{group_id}-sage"]')
        wait_for(
            automation,
            f"const g=(await window.mygo.call('Projects.GetCanvas',{json.dumps(project)})).groups.find(x=>x.id==={json.dumps(group_id)});"
            f"const el=document.querySelector('[data-testid=\"canvas-group-{group_id}\"]');"
            "return Boolean(g&&g.color==='sage'&&el?.dataset.groupColor==='sage');",
            "group recolored to sage",
        )

        # 3. 拖拽编组空白背景整体移动，核验成员同步平移且自由节点静止
        before_move = mygo_call(automation, "Projects.GetCanvas", project)
        before_coords = _node_coords(before_move, [member_a, member_b, free_node])
        drag_origin = automation.eval(
            f"const a=document.querySelector('[data-id=\"{member_a}\"]').getBoundingClientRect();"
            f"const b=document.querySelector('[data-id=\"{member_b}\"]').getBoundingClientRect();"
            "const x=(a.right+b.left)/2,y=a.top+a.height/2;"
            "const hit=document.elementFromPoint(x,y);"
            f"if(!hit||hit.getAttribute('data-testid')!=='canvas-group-{group_id}')throw new Error('group backdrop obscured');"
            "return {x,y};"
        )
        rd.drag_pointer(
            automation,
            (float(drag_origin["x"]), float(drag_origin["y"])),
            (float(drag_origin["x"]) + 60.0, float(drag_origin["y"]) + 40.0),
            steps=8,
        )
        flush_pending(automation)
        wait_for(
            automation,
            f"const c=await window.mygo.call('Projects.GetCanvas',{json.dumps(project)});"
            f"const m=Object.fromEntries(c.nodes.map(e=>[e.node.id,e]));"
            f"return Math.abs(m[{json.dumps(member_a)}].x-({before_coords[member_a][0]}))>40"
            f"&&Math.abs(m[{json.dumps(member_b)}].x-({before_coords[member_b][0]}))>40;",
            "group members moved together",
        )
        after_move = mygo_call(automation, "Projects.GetCanvas", project)
        after_coords = _node_coords(after_move, [member_a, member_b, free_node])
        dx_a = after_coords[member_a][0] - before_coords[member_a][0]
        dy_a = after_coords[member_a][1] - before_coords[member_a][1]
        dx_b = after_coords[member_b][0] - before_coords[member_b][0]
        dy_b = after_coords[member_b][1] - before_coords[member_b][1]
        assert abs(dx_a - dx_b) < 2.0 and abs(dy_a - dy_b) < 2.0, (dx_a, dy_a, dx_b, dy_b)
        assert abs(after_coords[free_node][0] - before_coords[free_node][0]) < 0.5
        assert abs(after_coords[free_node][1] - before_coords[free_node][1]) < 0.5

    flush_pending(automation)
    final_canvas = mygo_call(automation, "Projects.GetCanvas", project)
    orig_ids = sorted([member_a, member_b])
    return {
        "group_id": group_id,
        "name": "镜头一",
        "color": "sage",
        "member_ids": orig_ids,
        "member_coords": _node_coords(final_canvas, orig_ids),
    }


def verify_canvas_groups_persisted(
    automation: Automation, env: dict[str, str], project: str, state: dict[str, Any]
) -> None:
    """重启后校验编组持久化还原，并验证 Ctrl+Shift+G 取消编组保留成员节点与坐标"""
    group_id = str(state["group_id"])
    orig_ids = list(state["member_ids"])
    canvas = mygo_call(automation, "Projects.GetCanvas", project)
    groups = _groups_by_id(canvas)
    assert group_id in groups, (group_id, groups)
    assert (
        groups[group_id]["name"] == state["name"] and groups[group_id]["color"] == state["color"]
    ), groups[group_id]
    assert _member_ids(canvas, group_id) == orig_ids
    actual_coords = _node_coords(canvas, orig_ids)
    for nid in orig_ids:
        assert abs(actual_coords[nid][0] - state["member_coords"][nid][0]) < 0.5
        assert abs(actual_coords[nid][1] - state["member_coords"][nid][1]) < 0.5
    wait_for(
        automation,
        f"const el=document.querySelector('[data-testid=\"canvas-group-{group_id}\"]');"
        f"const t=document.querySelector('[data-testid=\"canvas-group-title-{group_id}\"]');"
        f"return Boolean(el&&el.dataset.groupColor==={json.dumps(state['color'])}"
        f"&&t?.textContent?.trim()==={json.dumps(state['name'])});",
        f"restored group {group_id} DOM",
    )

    avg_x = sum(xy[0] for xy in state["member_coords"].values()) / len(orig_ids) + 112.0
    avg_y = sum(xy[1] for xy in state["member_coords"].values()) / len(orig_ids) + 50.0
    _center_viewport_on(
        automation, project, avg_x, avg_y, 0.85, "viewport centered on persisted group"
    )

    with RemoteDesktopSession(env) as rd:
        _ensure_canvas_focus(automation, rd)
        rd.click_selector(automation, f'[data-testid="canvas-group-title-{group_id}"]')
        wait_selector(
            automation,
            f'[data-testid="canvas-group-{group_id}"].is-selected',
            "original group selected before ungroup",
        )
        rd.press_keycode(_KEY_G, ctrl=True, shift=True)
        wait_for(
            automation,
            f"const c=await window.mygo.call('Projects.GetCanvas',{json.dumps(project)});"
            f"return !(c.groups||[]).some(g=>g.id==={json.dumps(group_id)})"
            f"&&!document.querySelector('[data-testid=\"canvas-group-{group_id}\"]');",
            "Ctrl+Shift+G dissolves original group",
        )
        after_ungroup = mygo_call(automation, "Projects.GetCanvas", project)
        entries_after_ungroup = _canvas_entries_by_id(after_ungroup)
        for nid in orig_ids:
            assert nid in entries_after_ungroup
            assert (entries_after_ungroup[nid].get("group_id") or "") == ""
            assert abs(float(entries_after_ungroup[nid]["x"]) - state["member_coords"][nid][0]) < 0.5
            assert abs(float(entries_after_ungroup[nid]["y"]) - state["member_coords"][nid][1]) < 0.5
