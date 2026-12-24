"""画布编组全链路无头桌面 E2E：框选编组、重命名与色标、整组移动、拖入吸纳规整、搜索定位与小地图、复制粘贴、双向撤销重做、重启持久化与取消编组"""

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
    node_ids,
    set_input,
    wait_selector,
    wait_viewport_stable,
)
from .harness import Automation, wait_for
from .remote_desktop import (
    BTN_LEFT,
    KEY_C,
    KEY_ESC,
    KEY_F,
    KEY_V,
    KEY_Z,
    RemoteDesktopSession,
)

_KEY_D = 32
_KEY_G = 34
_KEY_DELETE = 111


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


def _assert_no_overlap_with_gap(
    subject: dict[str, Any], others: list[dict[str, Any]], min_gap: float = 23.5
) -> None:
    sx, sy, sw, sh = (
        float(subject["x"]),
        float(subject["y"]),
        float(subject["width"]),
        float(subject["height"]),
    )
    for other in others:
        ox, oy, ow, oh = (
            float(other["x"]),
            float(other["y"]),
            float(other["width"]),
            float(other["height"]),
        )
        separated = (
            sx + sw + min_gap <= ox
            or ox + ow + min_gap <= sx
            or sy + sh + min_gap <= oy
            or oy + oh + min_gap <= sy
        )
        assert separated, (subject, other)


def _center_viewport_on(
    automation: Automation, project: str, world_x: float, world_y: float, zoom: float, label: str
) -> None:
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
    """画布编组重启前全链路 E2E，返回待重启核验的编组持久化快照"""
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
        assert automation.eval("return document.querySelectorAll('.react-flow__node.selected').length;") == 0
        assert not exists(automation, "[data-testid=canvas-multi-selection]")

        # 2. 双击标题重命名为「镜头一」并切换莫兰迪色标为 sage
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
        wait_for(
            automation,
            f"return document.querySelector('[data-testid=\"canvas-group-title-{group_id}\"]')?.textContent?.trim()==='镜头一';",
            "group title rendered",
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
        before_group_z = int(_groups_by_id(before_move)[group_id]["z_index"])
        drag_origin = automation.eval(
            f"const a=document.querySelector('[data-id=\"{member_a}\"]').getBoundingClientRect();"
            f"const b=document.querySelector('[data-id=\"{member_b}\"]').getBoundingClientRect();"
            "const x=(a.right+b.left)/2,y=a.top+a.height/2;"
            "const hit=document.elementFromPoint(x,y);"
            f"if(!hit||hit.getAttribute('data-testid')!=='canvas-group-{group_id}')throw new Error('group backdrop obscured: '+(hit?.outerHTML?.slice(0,120)||'null'));"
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
        assert int(_groups_by_id(after_move)[group_id]["z_index"]) >= before_group_z

        # 3b. 从编组标题文字起拖整体移动，核验成员同步平移且自由节点静止
        before_title_coords = after_coords
        title_origin = automation.eval(
            f"const r=document.querySelector('[data-testid=\"canvas-group-title-{group_id}\"]').getBoundingClientRect();"
            "return {x:r.left+r.width/2,y:r.top+r.height/2};"
        )
        rd.drag_pointer(
            automation,
            (float(title_origin["x"]), float(title_origin["y"])),
            (float(title_origin["x"]) - 40.0, float(title_origin["y"]) - 20.0),
            steps=8,
        )
        flush_pending(automation)
        wait_for(
            automation,
            f"const c=await window.mygo.call('Projects.GetCanvas',{json.dumps(project)});"
            f"const m=Object.fromEntries(c.nodes.map(e=>[e.node.id,e]));"
            f"return Math.abs(m[{json.dumps(member_a)}].x-({before_title_coords[member_a][0]}))>25"
            f"&&Math.abs(m[{json.dumps(member_b)}].x-({before_title_coords[member_b][0]}))>25;",
            "group members moved by dragging title",
        )
        after_title_move = mygo_call(automation, "Projects.GetCanvas", project)
        after_title_coords = _node_coords(after_title_move, [member_a, member_b, free_node])
        tdx_a = after_title_coords[member_a][0] - before_title_coords[member_a][0]
        tdy_a = after_title_coords[member_a][1] - before_title_coords[member_a][1]
        tdx_b = after_title_coords[member_b][0] - before_title_coords[member_b][0]
        tdy_b = after_title_coords[member_b][1] - before_title_coords[member_b][1]
        assert abs(tdx_a - tdx_b) < 2.0 and abs(tdy_a - tdy_b) < 2.0, (tdx_a, tdy_a, tdx_b, tdy_b)
        assert abs(after_title_coords[free_node][0] - before_title_coords[free_node][0]) < 0.5
        assert abs(after_title_coords[free_node][1] - before_title_coords[free_node][1]) < 0.5
        after_move = after_title_move

        # 4. 将外部自由节点拖到已有成员上方，验证虚线吸纳高亮、自动加入与无重叠规整落位
        members_before_adopt = _node_coords(after_move, [member_a, member_b])
        adopt_points = automation.eval(
            f"const f=document.querySelector('[data-id=\"{free_node}\"] .node-main-card').getBoundingClientRect();"
            f"const a=document.querySelector('[data-id=\"{member_a}\"] .node-main-card').getBoundingClientRect();"
            "return {sx:f.left+f.width/2,sy:f.top+f.height/2,ex:a.left+a.width/2,ey:a.top+a.height/2};"
        )
        rd.move_pointer(automation, float(adopt_points["sx"]), float(adopt_points["sy"]))
        rd.pointer_down(BTN_LEFT)
        try:
            for step in range(1, 9):
                frac = step / 8.0
                rd.move_pointer(
                    automation,
                    float(adopt_points["sx"])
                    + (float(adopt_points["ex"]) - float(adopt_points["sx"])) * frac,
                    float(adopt_points["sy"])
                    + (float(adopt_points["ey"]) - float(adopt_points["sy"])) * frac,
                )
            wait_selector(
                automation,
                f'[data-testid="canvas-group-{group_id}"].is-drop-target',
                "group drop target preview",
            )
        finally:
            rd.pointer_up(BTN_LEFT)
        flush_pending(automation)
        wait_for(
            automation,
            f"const c=await window.mygo.call('Projects.GetCanvas',{json.dumps(project)});"
            f"const f=c.nodes.find(e=>e.node.id==={json.dumps(free_node)});"
            f"return f?.group_id==={json.dumps(group_id)};",
            "free node adopted into group",
        )
        after_adopt = mygo_call(automation, "Projects.GetCanvas", project)
        assert _member_ids(after_adopt, group_id) == sorted([member_a, member_b, free_node])
        adopt_entries = _canvas_entries_by_id(after_adopt)
        for nid, (orig_x, orig_y) in members_before_adopt.items():
            assert (
                abs(float(adopt_entries[nid]["x"]) - orig_x) < 0.5
                and abs(float(adopt_entries[nid]["y"]) - orig_y) < 0.5
            ), (nid, adopt_entries[nid], orig_x, orig_y)
        _assert_no_overlap_with_gap(
            adopt_entries[free_node], [adopt_entries[member_a], adopt_entries[member_b]]
        )

        # 5. Ctrl+F 搜索编组名称验证高亮、保持缩放居中定位、小地图同步与 Esc 焦点交接
        _center_viewport_on(
            automation, project, 180.0, base_y - 220.0, 0.9, "off-center viewport before group search"
        )
        zoom_before_search = float(
            automation.eval(
                "return Number(document.querySelector('[data-testid=\"workspace\"]').dataset.viewportZoom);"
            )
        )
        automation.eval("document.querySelector('.ticket-canvas').focus();return true;")
        rd.press_keycode(KEY_F, ctrl=True)
        wait_selector(automation, "[data-testid=canvas-search-input]", "group search input", visible=True)
        set_input(automation, "canvas-search-input", "镜头一")
        wait_for(
            automation,
            "return document.querySelector('[data-testid=canvas-search-count]')?.textContent?.trim()==='1 / 1'"
            f"&&document.querySelector('[data-testid=\"canvas-group-{group_id}\"]')?.dataset.groupSearchMatch==='current'"
            f"&&document.querySelector('[data-testid=\"canvas-group-{group_id}\"]')?.classList.contains('is-selected')"
            f"&&document.querySelector('[data-testid=\"canvas-group-title-{group_id}\"] mark')?.textContent==='镜头一';",
            "group search match highlighted and selected",
        )
        wait_for(
            automation,
            f"const r=document.querySelector('[data-minimap-group-id=\"{group_id}\"]');"
            "return Boolean(r&&r.dataset.groupColor==='sage'&&r.dataset.searchMatch==='current'&&Number(r.getAttribute('width'))>0&&Number(r.getAttribute('height'))>0);",
            "minimap renders colored and highlighted group rect",
        )
        assert not exists(automation, "[data-testid=node-configuration-dock]")
        wait_viewport_stable(automation, "group search centering settled")
        centered_check = automation.eval(
            f"const r=document.querySelector('[data-testid=\"canvas-group-{group_id}\"]').getBoundingClientRect();"
            "return {cx:r.left+r.width/2,cy:r.top+r.height/2,vw:innerWidth,vh:innerHeight,"
            "zoom:Number(document.querySelector('[data-testid=\"workspace\"]').dataset.viewportZoom)};"
        )
        assert abs(float(centered_check["zoom"]) - zoom_before_search) < 0.01, (
            centered_check,
            zoom_before_search,
        )
        assert abs(float(centered_check["cx"]) - float(centered_check["vw"]) / 2.0) < 4.0, centered_check
        assert abs(float(centered_check["cy"]) - float(centered_check["vh"]) / 2.0) < 4.0, centered_check
        rd.press_keycode(KEY_ESC)
        wait_selector(automation, "[data-testid=canvas-search-bar]", "group search closed", absent=True)
        wait_for(
            automation,
            f"return document.activeElement?.getAttribute('data-testid')==='canvas-group-{group_id}';",
            "focus handed off to matched group",
        )

        # 6. 选中编组 Ctrl+C / Ctrl+V 复制粘贴保留副本编组
        nodes_before_paste = set(node_ids(automation))
        groups_before_paste = set(_groups_by_id(mygo_call(automation, "Projects.GetCanvas", project)))
        rd.press_keycode(KEY_C, ctrl=True)
        wait_for(
            automation,
            "return document.querySelector('[data-testid=canvas-notice]')?.textContent?.includes('已复制 3 个节点')===true;",
            "copied 3 group members notice",
        )
        rd.press_keycode(KEY_V, ctrl=True)
        wait_for(
            automation,
            f"const c=await window.mygo.call('Projects.GetCanvas',{json.dumps(project)});"
            f"return c.nodes.length==={len(nodes_before_paste) + 3}&&(c.groups||[]).length==={len(groups_before_paste) + 1};",
            "pasted group and 3 copy nodes",
        )
        after_paste = mygo_call(automation, "Projects.GetCanvas", project)
        copy_group_id = next(iter(set(_groups_by_id(after_paste)) - groups_before_paste))
        copy_group = _groups_by_id(after_paste)[copy_group_id]
        copy_member_ids = sorted(set(node_ids(automation)) - nodes_before_paste)
        assert copy_group_id != group_id
        assert copy_group["name"] == "镜头一 副本" and copy_group["color"] == "sage", copy_group
        assert _member_ids(after_paste, copy_group_id) == copy_member_ids
        assert len(copy_member_ids) == 3

        # 7. Ctrl+Z / Ctrl+Shift+Z 验证粘贴编组双向撤销与重做及可点击编组轻提示
        assert mygo_call(automation, "Undo.State", project)["next_kind"] == "paste_nodes"
        automation.eval("document.querySelector('.ticket-canvas').focus();return true;")
        rd.press_keycode(KEY_Z, ctrl=True)
        wait_for(
            automation,
            f"const c=await window.mygo.call('Projects.GetCanvas',{json.dumps(project)});"
            f"return c.nodes.length==={len(nodes_before_paste)}&&(c.groups||[]).length==={len(groups_before_paste)}"
            f"&&!document.querySelector('[data-testid=\"canvas-group-{copy_group_id}\"]');",
            "undo pasted group removes copy group and members",
        )
        assert mygo_call(automation, "Undo.State", project)["next_redo_kind"] == "paste_nodes"
        rd.press_keycode(KEY_Z, ctrl=True, shift=True)
        wait_for(
            automation,
            f"const c=await window.mygo.call('Projects.GetCanvas',{json.dumps(project)});"
            f"return c.nodes.length==={len(nodes_before_paste) + 3}&&(c.groups||[]).length==={len(groups_before_paste) + 1}"
            f"&&!!document.querySelector('[data-testid=\"canvas-group-{copy_group_id}\"]');",
            "redo pasted group restores copy group and members",
        )
        after_redo = mygo_call(automation, "Projects.GetCanvas", project)
        redo_group = _groups_by_id(after_redo)[copy_group_id]
        assert redo_group["name"] == "镜头一 副本" and redo_group["color"] == "sage", redo_group
        assert _member_ids(after_redo, copy_group_id) == copy_member_ids
        wait_for(
            automation,
            "const n=document.querySelector('[data-testid=canvas-notice]');"
            "return Boolean(n&&n.tagName==='BUTTON'&&n.textContent?.includes('已重做：')&&n.textContent?.includes('镜头一 副本'));",
            "redo paste group clickable notice",
        )

        # 8. Ctrl+D 复刻整组偏移 (+36, +72)，副本标题置顶不透明且色标圆点真实命中不被拦截
        copy_before_dup = mygo_call(automation, "Projects.GetCanvas", project)
        copy_coords_before_dup = _node_coords(copy_before_dup, copy_member_ids)
        groups_before_dup = set(_groups_by_id(copy_before_dup))
        nodes_before_dup = set(node_ids(automation))
        rd.click_selector(automation, f'[data-testid="canvas-group-title-{copy_group_id}"]')
        wait_selector(
            automation,
            f'[data-testid="canvas-group-{copy_group_id}"].is-selected',
            "copy group selected before Ctrl+D",
        )
        rd.press_keycode(_KEY_D, ctrl=True)
        wait_for(
            automation,
            f"const c=await window.mygo.call('Projects.GetCanvas',{json.dumps(project)});"
            f"return (c.groups||[]).length==={len(groups_before_dup) + 1};",
            "group duplicated via Ctrl+D",
        )
        after_dup = mygo_call(automation, "Projects.GetCanvas", project)
        dup_group_id = next(iter(set(_groups_by_id(after_dup)) - groups_before_dup))
        dup_member_ids = sorted(set(node_ids(automation)) - nodes_before_dup)
        assert len(dup_member_ids) == 3
        dup_coords = _node_coords(after_dup, dup_member_ids)
        src_ys = sorted(xy[1] for xy in copy_coords_before_dup.values())
        dst_ys = sorted(xy[1] for xy in dup_coords.values())
        src_xs = sorted(xy[0] for xy in copy_coords_before_dup.values())
        dst_xs = sorted(xy[0] for xy in dup_coords.values())
        for sx, dx in zip(src_xs, dst_xs):
            assert abs((dx - sx) - 36.0) < 0.5, (sx, dx)
        for sy, dy in zip(src_ys, dst_ys):
            assert abs((dy - sy) - 72.0) < 0.5, (sy, dy)
        wait_for(
            automation,
            f"const trigger=document.querySelector('[data-testid=\"canvas-group-color-trigger-{dup_group_id}\"]');"
            "if(!trigger)return false;"
            "const host=trigger.closest('.canvas-group-header-elevated');"
            "if(!host)return false;"
            "const bg=getComputedStyle(trigger.closest('.canvas-group-header')).backgroundColor;"
            "const r=trigger.getBoundingClientRect();"
            "const hit=document.elementFromPoint(r.left+r.width/2,r.top+r.height/2);"
            "return bg==='rgb(20, 23, 31)'&&Boolean(hit&&trigger.contains(hit));",
            "duplicated group header elevated, opaque, and color trigger hit-testable",
        )
        rd.click_selector(automation, f'[data-testid="canvas-group-color-trigger-{dup_group_id}"]')
        wait_selector(
            automation,
            f'[data-testid="canvas-group-color-popover-{dup_group_id}"]',
            "duplicated group color popover opened",
            visible=True,
        )
        rd.press_keycode(KEY_ESC)
        wait_selector(
            automation,
            f'[data-testid="canvas-group-color-popover-{dup_group_id}"]',
            "duplicated group color popover closed",
            absent=True,
        )
        rd.press_keycode(_KEY_DELETE)
        wait_for(
            automation,
            f"const c=await window.mygo.call('Projects.GetCanvas',{json.dumps(project)});"
            f"return !(c.groups||[]).some(g=>g.id==={json.dumps(dup_group_id)});",
            "cleanup Ctrl+D duplicated group",
        )

        # 8b. 选中节点展开生成面板后按 Esc 收起，焦点回到 .ticket-canvas 且立即 Ctrl+C/Ctrl+V 产出自由节点
        rd.click_selector(automation, f'[data-canvas-main-card="{member_a}"]')
        wait_selector(automation, "[data-testid=node-configuration-dock]", "member config dock opened", visible=True)
        wait_for(
            automation,
            "return document.querySelectorAll('.canvas-group-header-elevated').length===0;",
            "selecting node demotes group header",
        )
        rd.press_keycode(KEY_ESC)
        wait_selector(automation, "[data-testid=node-configuration-dock]", "member config dock closed", absent=True)
        wait_for(
            automation,
            "return document.activeElement?.classList.contains('ticket-canvas')===true;",
            "Esc closing dock restores focus to canvas",
        )
        nodes_before_partial = set(node_ids(automation))
        rd.press_keycode(KEY_C, ctrl=True)
        wait_for(
            automation,
            "return document.querySelector('[data-testid=canvas-notice]')?.textContent?.includes('已复制 1 个节点')===true;",
            "copied 1 member after Esc from dock",
        )
        rd.press_keycode(KEY_V, ctrl=True)
        wait_for(
            automation,
            f"return (await window.mygo.call('Projects.GetCanvas',{json.dumps(project)})).nodes.length==={len(nodes_before_partial) + 1};",
            "pasted free node after Esc from dock",
        )
        after_partial = mygo_call(automation, "Projects.GetCanvas", project)
        pasted_free_id = next(iter(set(node_ids(automation)) - nodes_before_partial))
        assert (_canvas_entries_by_id(after_partial)[pasted_free_id].get("group_id") or "") == ""
        rd.press_keycode(_KEY_DELETE)
        wait_for(
            automation,
            f"return (await window.mygo.call('Projects.GetCanvas',{json.dumps(project)})).nodes.length==={len(nodes_before_partial)};",
            "cleanup pasted free node",
        )

    flush_pending(automation)
    final_canvas = mygo_call(automation, "Projects.GetCanvas", project)
    orig_ids = sorted([member_a, member_b, free_node])
    return {
        "group_id": group_id,
        "copy_group_id": copy_group_id,
        "name": "镜头一",
        "copy_name": "镜头一 副本",
        "color": "sage",
        "member_ids": orig_ids,
        "copy_member_ids": copy_member_ids,
        "member_coords": _node_coords(final_canvas, orig_ids),
        "copy_member_coords": _node_coords(final_canvas, copy_member_ids),
    }


def verify_canvas_groups_persisted(
    automation: Automation, env: dict[str, str], project: str, state: dict[str, Any]
) -> None:
    """重启后校验编组持久化还原，并验证 Delete 删除编组与节点、Ctrl+Z 恢复与 Ctrl+Shift+G 取消编组"""
    group_id = str(state["group_id"])
    copy_group_id = str(state["copy_group_id"])
    orig_ids = list(state["member_ids"])
    copy_ids = list(state["copy_member_ids"])
    canvas = mygo_call(automation, "Projects.GetCanvas", project)
    groups = _groups_by_id(canvas)
    for gid, expected_name, expected_members, expected_coords in (
        (group_id, state["name"], orig_ids, state["member_coords"]),
        (copy_group_id, state["copy_name"], copy_ids, state["copy_member_coords"]),
    ):
        assert gid in groups, (gid, groups)
        assert (
            groups[gid]["name"] == expected_name and groups[gid]["color"] == state["color"]
        ), groups[gid]
        assert _member_ids(canvas, gid) == expected_members
        actual_coords = _node_coords(canvas, expected_members)
        for nid in expected_members:
            assert abs(actual_coords[nid][0] - expected_coords[nid][0]) < 0.5
            assert abs(actual_coords[nid][1] - expected_coords[nid][1]) < 0.5
        wait_for(
            automation,
            f"const el=document.querySelector('[data-testid=\"canvas-group-{gid}\"]');"
            f"const t=document.querySelector('[data-testid=\"canvas-group-title-{gid}\"]');"
            f"const m=document.querySelector('[data-minimap-group-id=\"{gid}\"]');"
            f"return Boolean(el&&el.dataset.groupColor==={json.dumps(state['color'])}"
            f"&&t?.textContent?.trim()==={json.dumps(expected_name)}"
            f"&&m&&m.dataset.groupColor==={json.dumps(state['color'])});",
            f"restored group {gid} DOM and minimap",
        )

    all_coords = {**state["member_coords"], **state["copy_member_coords"]}
    avg_x = sum(xy[0] for xy in all_coords.values()) / len(all_coords) + 112.0
    avg_y = sum(xy[1] for xy in all_coords.values()) / len(all_coords) + 50.0
    _center_viewport_on(
        automation, project, avg_x, avg_y, 0.85, "viewport centered on persisted groups"
    )

    with RemoteDesktopSession(env) as rd:
        _ensure_canvas_focus(automation, rd)
        # 9. Delete 删除副本编组与成员节点，再 Ctrl+Z 完整恢复
        rd.click_selector(automation, f'[data-testid="canvas-group-title-{copy_group_id}"]')
        wait_selector(
            automation,
            f'[data-testid="canvas-group-{copy_group_id}"].is-selected',
            "copy group selected before delete",
        )
        rd.press_keycode(_KEY_DELETE)
        wait_for(
            automation,
            f"const c=await window.mygo.call('Projects.GetCanvas',{json.dumps(project)});"
            f"const gids=(c.groups||[]).map(g=>g.id),nids=c.nodes.map(e=>e.node.id);"
            f"return !gids.includes({json.dumps(copy_group_id)})"
            f"&&{json.dumps(copy_ids)}.every(id=>!nids.includes(id))"
            f"&&!document.querySelector('[data-testid=\"canvas-group-{copy_group_id}\"]');",
            "Delete removes copy group and its member nodes",
        )
        rd.press_keycode(KEY_Z, ctrl=True)
        wait_for(
            automation,
            f"const c=await window.mygo.call('Projects.GetCanvas',{json.dumps(project)});"
            f"const g=(c.groups||[]).find(x=>x.id==={json.dumps(copy_group_id)});"
            f"return Boolean(g&&g.name==={json.dumps(state['copy_name'])}&&g.color==={json.dumps(state['color'])}"
            f"&&document.querySelector('[data-testid=\"canvas-group-{copy_group_id}\"]'));",
            "Ctrl+Z restores deleted copy group and members",
        )
        restored = mygo_call(automation, "Projects.GetCanvas", project)
        assert _member_ids(restored, copy_group_id) == copy_ids
        restored_copy_coords = _node_coords(restored, copy_ids)
        for nid in copy_ids:
            assert abs(restored_copy_coords[nid][0] - state["copy_member_coords"][nid][0]) < 0.5
            assert abs(restored_copy_coords[nid][1] - state["copy_member_coords"][nid][1]) < 0.5
        wait_for(
            automation,
            "const n=document.querySelector('[data-testid=canvas-notice]');"
            "return Boolean(n&&n.tagName==='BUTTON'&&n.textContent?.includes('已撤销：')&&n.textContent?.includes('镜头一 副本'));",
            "undo deleted group clickable notice",
        )

        # 10. Ctrl+Shift+G 取消原编组并完整保留成员节点与坐标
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
        assert copy_group_id in _groups_by_id(after_ungroup)
