"""真实指针验证画布小地图真实尺寸同步、线性居中跳转、保偏移拖拽平移、底栏开关与 860×560 窄视口避让"""

from __future__ import annotations

import json
import math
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
from .media_fixtures import write_png
from .remote_desktop import KEY_ENTER, KEY_ESC, KEY_SPACE, RemoteDesktopSession, install_focus_probe

MINIMAP = "[data-testid=canvas-minimap]"
MINIMAP_SVG = "[data-testid=canvas-minimap-svg]"
MINIMAP_VIEWPORT = "[data-testid=canvas-minimap-viewport]"
MINIMAP_TOGGLE = "[data-testid=canvas-minimap-toggle]"
MINIMAP_COLLAPSE = "[data-testid=canvas-minimap-collapse]"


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


def _minimap_hud_layout(automation: Automation) -> dict[str, Any]:
    return automation.eval(
        "const rect=sel=>{const el=document.querySelector(sel);if(!el)return null;const r=el.getBoundingClientRect();"
        "return {left:r.left,top:r.top,right:r.right,bottom:r.bottom,width:r.width,height:r.height};};"
        "const hit=sel=>{const el=document.querySelector(sel);if(!el)return false;const r=el.getBoundingClientRect();"
        "const h=document.elementFromPoint(r.left+r.width/2,r.top+r.height/2);return Boolean(h&&(h===el||el.contains(h)));};"
        "return {width:innerWidth,height:innerHeight,"
        "docScrollWidth:document.documentElement.scrollWidth,bodyScrollWidth:document.body.scrollWidth,"
        "minimap:rect('[data-testid=canvas-minimap]'),"
        "controls:rect('[data-testid=canvas-view-controls]'),"
        "settings:rect('[data-testid=workspace-settings-button]'),"
        "toolbar:rect('[data-testid=canvas-toolbar]'),"
        "hit:{minimap:hit('[data-testid=canvas-minimap]'),"
        "toggle:hit('[data-testid=canvas-minimap-toggle]'),"
        "controls:hit('[data-testid=canvas-view-controls]'),"
        "settings:hit('[data-testid=workspace-settings-button]'),"
        "toolbarAdd:hit('[data-testid=toolbar-add]')}};"
    )


def _assert_hud_disjoint(layout: dict[str, Any], label: str) -> None:
    assert layout["docScrollWidth"] <= layout["width"] + 1, (label, layout)
    assert layout["bodyScrollWidth"] <= layout["width"] + 1, (label, layout)
    keys = ("minimap", "controls", "settings", "toolbar")
    for key in keys:
        rect = layout[key]
        assert rect is not None, (label, key, layout)
        assert (
            rect["left"] >= -0.5
            and rect["top"] >= -0.5
            and rect["right"] <= layout["width"] + 0.5
            and rect["bottom"] <= layout["height"] + 0.5
        ), (label, key, rect, layout)
    for i, first_key in enumerate(keys):
        for second_key in keys[i + 1 :]:
            assert not _rect_intersects(layout[first_key], layout[second_key]), (
                label,
                first_key,
                second_key,
                layout[first_key],
                layout[second_key],
            )
    assert all(layout["hit"].values()), (label, layout["hit"])


def _minimap_node_screen_rect(automation: Automation, node_id: str) -> dict[str, float]:
    rect = automation.eval(
        f"const el=document.querySelector('[data-minimap-node-id=\"{node_id}\"]');"
        "if(!el)return null;const r=el.getBoundingClientRect();"
        "return {left:r.left,top:r.top,right:r.right,bottom:r.bottom,width:r.width,height:r.height,"
        "svgX:Number(el.getAttribute('x')),svgY:Number(el.getAttribute('y')),"
        "svgW:Number(el.getAttribute('width')),svgH:Number(el.getAttribute('height'))};"
    )
    assert rect is not None, f"missing minimap node rect for {node_id}"
    return rect


def _run_minimap_navigation_flow(automation: Automation, env: dict[str, str], temp_path: Path) -> None:
    project = dom.create_project(automation, f"Minimap Nav {time.strftime('%H%M%S')}")
    dom.wait_selector(automation, MINIMAP, "minimap open by default", visible=True)
    assert automation.eval(
        f"return document.querySelector({json.dumps(MINIMAP_TOGGLE)})?.getAttribute('aria-pressed');"
    ) == "true"

    _assert_hud_disjoint(_minimap_hud_layout(automation), "1280x860 initial")
    cursors = automation.eval(
        f"return {{container:getComputedStyle(document.querySelector({json.dumps(MINIMAP)})).cursor,"
        f"viewport:getComputedStyle(document.querySelector({json.dumps(MINIMAP_VIEWPORT)})).cursor}};"
    )
    assert cursors == {"container": "pointer", "viewport": "grab"}, cursors

    near_id = dom.add_node(automation, "image")
    far_id = dom.add_node(automation, "image")
    # 非 16:9 素材（320×200 = 1.6）验证缩略块比例严格跟随真实显示尺寸
    near_png = write_png(temp_path / "minimap-near.png", 320, 200, (72, 132, 180))
    dom.import_node_media(automation, near_id, near_png)
    wait_for(
        automation,
        f"const m=(await window.mygo.call('Nodes.GetNode',{json.dumps(near_id)})).media;"
        "return Boolean(m&&m.width===320&&m.height===200);",
        "near image intrinsic dimensions",
    )
    dom.mygo_call(
        automation,
        "Projects.UpdateNodePositions",
        project,
        [
            {"id": near_id, "x": 100, "y": 160, "z_index": 10},
            {"id": far_id, "x": 2200, "y": 1100, "z_index": 11},
        ],
    )
    dom.mygo_call(automation, "Projects.UpdateViewport", project, {"x": 0, "y": 0, "zoom": 0.8})
    dom.flush_pending(automation)
    wait_for(
        automation,
        "const w=document.querySelector('[data-testid=\"workspace\"]');"
        "return Math.abs(Number(w.dataset.viewportX))<0.5"
        "&&Math.abs(Number(w.dataset.viewportY))<0.5"
        "&&Math.abs(Number(w.dataset.viewportZoom)-0.8)<0.01;",
        "viewport reset for minimap navigation",
    )
    time.sleep(0.2)

    before_mini_near = _minimap_node_screen_rect(automation, near_id)
    assert abs(before_mini_near["svgW"] / before_mini_near["svgH"] - 1.6) < 0.08, before_mini_near

    with RemoteDesktopSession(env) as rd:
        _ensure_keyboard_focus(automation, rd)

        # 1. 真实拖拽单节点角点放大，校验小地图对应缩略块真实尺寸比例同步变化
        rd.click_selector(automation, f"[data-testid=node-name-label-floating-{near_id}]")
        se_sel = f"[data-testid=resize-handle-{near_id}-se]"
        dom.wait_selector(automation, se_sel, "near SE resize handle", visible=True)
        handle_pt = automation.eval(
            f"const h=document.querySelector({json.dumps(se_sel)}),r=h.getBoundingClientRect();"
            "return {x:r.left+r.width/2,y:r.top+r.height/2};"
        )
        rd.drag_pointer(
            automation,
            (handle_pt["x"], handle_pt["y"]),
            (handle_pt["x"] + 160, handle_pt["y"] + 100),
            steps=8,
        )
        dom.flush_pending(automation)
        wait_for(
            automation,
            f"const ls=await window.mygo.call('Projects.GetCanvasLayouts',{json.dumps(project)},[{json.dumps(near_id)}]);"
            "return ls.length===1&&ls[0].width>340;",
            "near node enlarged layout persisted",
        )
        time.sleep(0.2)
        after_mini_near = _minimap_node_screen_rect(automation, near_id)
        assert after_mini_near["svgW"] > before_mini_near["svgW"] * 1.4, (before_mini_near, after_mini_near)
        assert abs(after_mini_near["svgW"] / after_mini_near["svgH"] - 1.6) < 0.08, after_mini_near
        dom.deselect_canvas(automation)

        # 2. 真实点击小地图远端节点区：直线平滑居中且全程缩放恒定 0.8
        far_mini = _minimap_node_screen_rect(automation, far_id)
        target_x = far_mini["left"] + far_mini["width"] / 2
        target_y = far_mini["top"] + far_mini["height"] / 2
        vp_rect = automation.eval(
            f"const r=document.querySelector({json.dumps(MINIMAP_VIEWPORT)}).getBoundingClientRect();"
            "return {left:r.left,right:r.right,top:r.top,bottom:r.bottom};"
        )
        assert not (
            vp_rect["left"] <= target_x <= vp_rect["right"]
            and vp_rect["top"] <= target_y <= vp_rect["bottom"]
        ), (far_mini, vp_rect)

        before_click_vp = dom.read_viewport(automation)
        automation.eval(
            "window.__mmSamples=[];window.__mmStop=false;"
            "const tick=()=>{const w=document.querySelector('[data-testid=\"workspace\"]');"
            "const vp=document.querySelector('.react-flow__viewport');"
            "if(w&&vp){const m=new DOMMatrixReadOnly(getComputedStyle(vp).transform);"
            "window.__mmSamples.push({tx:m.e,ty:m.f,zoom:m.a,wsZoom:Number(w.dataset.viewportZoom)});}"
            "if(!window.__mmStop)requestAnimationFrame(tick);};requestAnimationFrame(tick);return true;"
        )
        try:
            rd.click_point(automation, target_x, target_y)
            wait_for(
                automation,
                "const w=document.querySelector('[data-testid=\"workspace\"]');"
                "const x=Number(w.dataset.viewportX),y=Number(w.dataset.viewportY),z=Number(w.dataset.viewportZoom);"
                "const cx=(-x+innerWidth/2)/z,cy=(-y+innerHeight/2)/z;"
                "return Math.abs(cx-2312)<25&&Math.abs(cy-1163)<25&&Math.abs(z-0.8)<0.01;",
                "minimap outside click centers far node",
                timeout=4.0,
            )
            after_click_vp = dom.wait_viewport_stable(automation, "minimap click jump settled")
            samples = automation.eval("window.__mmStop=true;const s=window.__mmSamples.slice();delete window.__mmSamples;delete window.__mmStop;return s;")
        except Exception:
            automation.eval("window.__mmStop=true;delete window.__mmSamples;delete window.__mmStop;return true;")
            raise
        assert len(samples) >= 2, samples
        assert all(abs(sample["zoom"] - 0.8) < 0.01 for sample in samples), samples
        dx = after_click_vp[0] - before_click_vp[0]
        dy = after_click_vp[1] - before_click_vp[1]
        total_len = math.hypot(dx, dy)
        assert total_len > 100, (before_click_vp, after_click_vp)
        progresses: list[float] = []
        for sample in samples:
            rx = sample["tx"] - before_click_vp[0]
            ry = sample["ty"] - before_click_vp[1]
            perp = abs(rx * dy - ry * dx) / total_len
            assert perp < 2.0, (perp, sample, before_click_vp, after_click_vp)
            progresses.append((rx * dx + ry * dy) / (total_len * total_len))
        assert all(progresses[i] + 1e-4 >= progresses[i - 1] for i in range(1, len(progresses))), progresses
        assert any(0.02 < progress < 0.98 for progress in progresses), progresses

        # 3. 真实在小地图视口框内拖拽：grabbing 光标、不污染抓手 panning、松手前连续平移、冻结节点无漂移并落盘
        before_drag_vp = dom.read_viewport(automation)
        before_drag_near = _minimap_node_screen_rect(automation, near_id)
        before_drag_far = _minimap_node_screen_rect(automation, far_id)
        vp_box = automation.eval(
            f"const r=document.querySelector({json.dumps(MINIMAP_VIEWPORT)}).getBoundingClientRect();"
            "return {left:r.left,top:r.top,width:r.width,height:r.height};"
        )
        sx = vp_box["left"] + vp_box["width"] * 0.55
        sy = vp_box["top"] + vp_box["height"] * 0.55
        drag_samples: list[dict[str, Any]] = []
        rd.move_pointer(automation, sx, sy)
        rd.pointer_down()
        try:
            rd.move_pointer(automation, sx - 16, sy - 8)
            wait_for(
                automation,
                f"const m=document.querySelector({json.dumps(MINIMAP)});"
                "return Boolean(m&&m.classList.contains('is-dragging'));",
                "minimap dragging state active",
            )
            dragging_style = automation.eval(
                f"return {{cursor:getComputedStyle(document.querySelector({json.dumps(MINIMAP)})).cursor,"
                "canvasPanning:document.querySelector('.ticket-canvas')?.hasAttribute('data-canvas-panning')??false};"
            )
            assert dragging_style == {"cursor": "grabbing", "canvasPanning": False}, dragging_style
            prev_vp_x = before_drag_vp[0]
            wait_for(
                automation,
                f"return Number(document.querySelector('[data-testid=\"workspace\"]').dataset.viewportX) > {prev_vp_x} + 1;",
                "minimap drag viewport moved before step loop",
            )
            drag_samples.append({
                "vp": dom.read_viewport(automation),
                "near": _minimap_node_screen_rect(automation, near_id),
                "far": _minimap_node_screen_rect(automation, far_id),
            })
            prev_vp_x = drag_samples[-1]["vp"][0]
            for step in range(2, 7):
                rd.move_pointer(automation, sx - 16 - step * 8, sy - 8 - step * 4)
                wait_for(
                    automation,
                    f"return Number(document.querySelector('[data-testid=\"workspace\"]').dataset.viewportX) > {prev_vp_x} + 1;",
                    f"minimap drag step {step} viewport moved before pointer_up",
                )
                drag_samples.append({
                    "vp": dom.read_viewport(automation),
                    "near": _minimap_node_screen_rect(automation, near_id),
                    "far": _minimap_node_screen_rect(automation, far_id),
                })
                prev_vp_x = drag_samples[-1]["vp"][0]
        finally:
            rd.pointer_up()
        assert len(drag_samples) == 6, drag_samples
        for prev, curr in zip(drag_samples, drag_samples[1:], strict=False):
            assert curr["vp"][0] > prev["vp"][0] + 1, (prev["vp"], curr["vp"])
            assert curr["vp"][1] > prev["vp"][1] + 0.5, (prev["vp"], curr["vp"])
        for sample in drag_samples:
            assert abs(sample["vp"][2] - 0.8) < 0.01, sample["vp"]
            for key in ("svgX", "svgY", "svgW", "svgH"):
                assert abs(sample["near"][key] - before_drag_near[key]) < 1e-3, (key, before_drag_near, sample["near"])
                assert abs(sample["far"][key] - before_drag_far[key]) < 1e-3, (key, before_drag_far, sample["far"])
        wait_for(
            automation,
            f"const m=document.querySelector({json.dumps(MINIMAP)});"
            "return Boolean(m&&!m.classList.contains('is-dragging'));",
            "minimap dragging state cleared",
        )
        after_drag_vp = dom.wait_viewport_stable(automation, "minimap drag settled")
        assert after_drag_vp[0] - before_drag_vp[0] > 200, (before_drag_vp, after_drag_vp)
        assert after_drag_vp[1] - before_drag_vp[1] > 100, (before_drag_vp, after_drag_vp)
        assert abs(after_drag_vp[2] - 0.8) < 0.01, after_drag_vp
        dom.flush_pending(automation)
        wait_for(
            automation,
            f"const v=(await window.mygo.call('Projects.GetCanvas',{json.dumps(project)})).project.viewport;"
            f"return Math.abs(v.x-({after_drag_vp[0]}))<1&&Math.abs(v.y-({after_drag_vp[1]}))<1&&Math.abs(v.zoom-0.8)<0.01;",
            "minimap dragged viewport persisted",
        )

        # 4. 点击与真实键盘 Enter/Space 激活底栏开关收起与重新展开小地图
        rd.click_selector(automation, MINIMAP_TOGGLE)
        dom.wait_selector(automation, MINIMAP, "minimap collapsed via toggle", absent=True)
        assert automation.eval(
            f"return document.querySelector({json.dumps(MINIMAP_TOGGLE)})?.getAttribute('aria-pressed');"
        ) == "false"
        rd.click_selector(automation, MINIMAP_TOGGLE)
        dom.wait_selector(automation, MINIMAP, "minimap reopened via toggle", visible=True)
        assert automation.eval(
            f"return document.querySelector({json.dumps(MINIMAP_TOGGLE)})?.getAttribute('aria-pressed');"
        ) == "true"

        install_focus_probe(automation)
        focused = automation.eval(
            f"const el=document.querySelector({json.dumps(MINIMAP_TOGGLE)});el.focus();"
            "window.__focusProbeLog.length=0;"
            "return document.activeElement?.getAttribute('data-testid')??null;"
        )
        assert focused == "canvas-minimap-toggle", focused
        rd.press_keycode(KEY_ENTER)
        dom.wait_selector(automation, MINIMAP, "minimap collapsed via trusted Enter", absent=True)
        assert automation.eval(
            f"return document.querySelector({json.dumps(MINIMAP_TOGGLE)})?.getAttribute('aria-pressed');"
        ) == "false"
        enter_log = automation.eval("const log=window.__focusProbeLog.slice();window.__focusProbeLog.length=0;return log;")
        assert any(
            e["type"] == "keydown" and e.get("key") == "Enter" and e.get("trusted") is True
            for e in enter_log
        ), enter_log

        rd.press_keycode(KEY_SPACE)
        dom.wait_selector(automation, MINIMAP, "minimap reopened via trusted Space", visible=True)
        assert automation.eval(
            f"return document.querySelector({json.dumps(MINIMAP_TOGGLE)})?.getAttribute('aria-pressed');"
        ) == "true"
        space_log = automation.eval(
            "const log=window.__focusProbeLog.slice();"
            "if (Array.isArray(window.__focusProbeLog)) window.__focusProbeLog.length = 0;"
            "return log;"
        )
        assert any(
            e["type"] == "keydown" and e.get("key") == " " and e.get("trusted") is True
            for e in space_log
        ), space_log

    automation.menu("文件", "退出 Kurobako")


def _run_minimap_narrow_flow(automation: Automation, env: dict[str, str]) -> None:
    dom.create_project(automation, f"Minimap Narrow {time.strftime('%H%M%S')}")
    dom.wait_selector(automation, MINIMAP, "narrow minimap open", visible=True)
    pressed_js = f"return document.querySelector({json.dumps(MINIMAP_TOGGLE)})?.getAttribute('aria-pressed');"
    assert automation.eval(pressed_js) == "true"
    layout = _minimap_hud_layout(automation)
    assert layout["width"] == 860 and layout["height"] == 560, layout
    _assert_hud_disjoint(layout, "860x560")

    with RemoteDesktopSession(env) as rd:
        _ensure_keyboard_focus(automation, rd)

        # 1. 悬停小地图渐显右上角无框 − 收起按钮，点击后收起且不改变视口
        minimap_now = layout["minimap"]
        assert minimap_now is not None, layout
        minimap_border = automation.eval(
            "const s=getComputedStyle(document.querySelector('[data-testid=canvas-minimap]'));"
            "return {top:parseFloat(s.borderTopWidth)||0,right:parseFloat(s.borderRightWidth)||0};"
        )
        rest_button = automation.eval(
            f"const b=document.querySelector({json.dumps(MINIMAP_COLLAPSE)});if(!b)return null;"
            "const s=getComputedStyle(b),r=b.getBoundingClientRect();"
            "return {opacity:Number(s.opacity),pointerEvents:s.pointerEvents,text:b.textContent??'',"
            "aria:b.getAttribute('aria-label')??'',title:b.getAttribute('title')??'',"
            "left:r.left,top:r.top,right:r.right,bottom:r.bottom,width:r.width,height:r.height};"
        )
        assert rest_button is not None, "missing minimap collapse button"
        assert rest_button["text"] == "" and rest_button["aria"] and rest_button["title"], rest_button
        hover_none = bool(automation.eval("return matchMedia('(hover: none)').matches;"))
        if hover_none:
            assert rest_button["opacity"] >= 0.99 and rest_button["pointerEvents"] == "auto", rest_button
        else:
            assert rest_button["opacity"] == 0 and rest_button["pointerEvents"] == "none", rest_button
            rd.move_pointer(
                automation,
                minimap_now["left"] + minimap_now["width"] * 0.5,
                minimap_now["top"] + minimap_now["height"] * 0.5,
            )
            wait_for(
                automation,
                f"const b=document.querySelector({json.dumps(MINIMAP_COLLAPSE)});if(!b)return false;"
                "const s=getComputedStyle(b);return Number(s.opacity)>=0.99&&s.pointerEvents==='auto'"
                "&&b.getAnimations().every(a=>a.playState!=='running');",
                "minimap collapse button revealed on hover",
            )
        revealed = dom.rect_of(automation, MINIMAP_COLLAPSE)
        assert abs(revealed["width"] - 24) <= 1 and abs(revealed["height"] - 24) <= 1, revealed
        assert (
            abs(revealed["right"] - (minimap_now["right"] - minimap_border["right"] - 4)) <= 1
        ), (revealed, minimap_now, minimap_border)
        assert (
            abs(revealed["top"] - (minimap_now["top"] + minimap_border["top"] + 4)) <= 1
        ), (revealed, minimap_now, minimap_border)
        viewport_before = dom.read_viewport(automation)
        rd.click_selector(automation, MINIMAP_COLLAPSE)
        dom.wait_selector(automation, MINIMAP, "narrow minimap collapsed via corner button", absent=True)
        assert automation.eval(pressed_js) == "false"
        time.sleep(0.25)
        viewport_after = dom.read_viewport(automation)
        assert all(
            abs(a - b) < 0.5 for a, b in zip(viewport_before, viewport_after)
        ), (viewport_before, viewport_after)

        # 2. 底栏开关可重新展开，工具栏保持可点击
        rd.click_selector(automation, MINIMAP_TOGGLE)
        dom.wait_selector(automation, MINIMAP, "narrow minimap reopened", visible=True)
        assert automation.eval(pressed_js) == "true"
        rd.click_selector(automation, "[data-testid=toolbar-add]")
        dom.wait_selector(automation, "[data-testid=add-text]", "narrow toolbar clickable")
        rd.press_keycode(KEY_ESC)
        dom.wait_selector(automation, "[data-testid=add-text]", "narrow menu closed", absent=True)

    automation.menu("文件", "退出 Kurobako")


def verify_canvas_minimap(ctx: SuiteContext) -> None:
    """运行小地图 1280×860 交互闭环与 860×560 最小桌面窗口防遮挡验收"""
    with ctx.make_temp_dir(prefix="kb-minimap-") as temp:
        temp_path = Path(temp)
        socket_path = temp_path / "automation.sock"
        env = make_app_env(
            os.environ.copy(),
            temp_path / "config",
            temp_path / "data",
            socket_path,
            extra=ctx.extra_env,
        )
        with isolated_desktop(temp_path, env):
            launch_and_run(
                ctx.app,
                env,
                socket_path,
                temp_path / "minimap.log",
                lambda automation, _w, _p: _run_minimap_navigation_flow(automation, env, temp_path),
            )

    with ctx.make_temp_dir(prefix="kb-minimap-860-") as temp:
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
                temp_path / "minimap-narrow.log",
                lambda automation, _w, _p: _run_minimap_narrow_flow(automation, env),
            )
