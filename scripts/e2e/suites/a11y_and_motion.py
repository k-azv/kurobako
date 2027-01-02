"""域 8：Mutter 可信键盘/指针输入模态、焦点归还与查看器舞台原生焦点环防泄漏"""

from __future__ import annotations

import json
from pathlib import Path
import time
from typing import Any

from e2e import dom, harness


REQUIRED_CAPABILITIES: tuple[str, ...] = (harness.CAP_TRUSTED_INPUT,)
from e2e.media_fixtures import write_png
from e2e.remote_desktop import (
    BTN_LEFT,
    KEY_A,
    KEY_ESC,
    KEY_F10,
    RemoteDesktopSession,
    clear_pointer_log,
    install_focus_probe,
    read_pointer_log,
    sample_stage_edge,
    tab_roundtrip,
)


def _open_viewer_card(automation: harness.Automation, node_id: str) -> None:
    sel = f'[data-id="{node_id}"] .node-main-card'
    info = automation.eval(
        f"const el=document.querySelector({json.dumps(sel)});if(!el)throw new Error('missing '+{json.dumps(sel)});"
        "const r=el.getBoundingClientRect(),x=r.left+r.width*0.82,y=r.top+r.height*0.18,hit=document.elementFromPoint(x,y);"
        f"return {{x,y,ok:Boolean(hit&&hit.closest({json.dumps(sel)}))}};"
    )
    assert info["ok"], (node_id, info)
    dom.double_click(automation, sel, point=(info["x"], info["y"]))
    dom.wait_selector(automation, "[aria-label=媒体查看器]", "media viewer")


def _outline_style(automation: harness.Automation, selector: str) -> dict[str, Any]:
    return automation.eval(
        f"const t=document.querySelector({json.dumps(selector)});if(!t)throw new Error('missing style target '+{json.dumps(selector)});"
        "const s=getComputedStyle(t);"
        "return {outlineStyle:s.outlineStyle,modality:document.documentElement.dataset.focusModality??null};"
    )


def _verify_home_tab_and_menu_focus(automation: harness.Automation, rd: RemoteDesktopSession) -> str:
    project_id = dom.create_project(automation, f"E2E 焦点模态 {time.strftime('%H%M%S')}")
    dom.back_to_projects(automation)
    dom.wait_selector(automation, "[data-testid=project-search-input]", "project home")
    rd.ensure_focus(automation)
    automation.eval(
        f"document.querySelector('[data-testid=open-project-{project_id}]').focus();"
        "if(Array.isArray(window.__focusProbeLog))window.__focusProbeLog.length=0;return true;"
    )
    more_id = f"project-card-more-{project_id}"
    try:
        for _ in range(3):
            automation.eval("window.__prevFocusEl = document.activeElement; return true;")
            rd.press_tab()
            harness.wait_for(
                automation,
                "return document.activeElement !== window.__prevFocusEl;",
                "trusted Tab advances focus",
                timeout=5.0,
            )
            if automation.eval("return document.activeElement?.getAttribute('data-testid');") == more_id:
                break
        else:
            raise AssertionError("trusted Tab did not reach the card more actions control")
    finally:
        automation.eval("delete window.__prevFocusEl; return true;")
    probe_log = automation.eval(
        "return {hasFocus:document.hasFocus(),active:document.activeElement?.getAttribute('data-testid'),log:window.__focusProbeLog??null};"
    )
    tab_events = [e for e in (probe_log["log"] or []) if e["type"] == "keydown" and e.get("code") == "Tab"]
    assert tab_events and all(e["trusted"] for e in tab_events), probe_log

    # 指针交互后 Shift+F10 不受 WebKitGTK :focus-visible 启发式影响，必须进入键盘模态并归还焦点
    rd.click_selector(automation, "[data-testid=project-search-input]")
    automation.eval(
        f"const el=document.querySelector('[data-testid=open-project-{project_id}]');"
        "if(!el)throw new Error('missing project open button');el.focus({preventScroll:true});return true;"
    )
    assert automation.eval("return document.documentElement.dataset.focusModality;") == "pointer"
    rd.press_keycode(KEY_F10, shift=True)
    dom.wait_selector(automation, "[data-testid=project-card-menu]", "project card menu", visible=True)
    harness.wait_for(
        automation,
        "return document.activeElement?.getAttribute('data-testid')==='project-context-open';",
        "project menu entry focus",
    )
    assert automation.eval("return document.documentElement.dataset.focusModality;") == "keyboard"
    rd.press_keycode(KEY_ESC)
    dom.wait_selector(automation, "[data-testid=project-card-menu]", "project card menu closed", absent=True)
    harness.wait_for(
        automation,
        f"return document.activeElement?.getAttribute('data-testid')==='open-project-{project_id}';",
        "focus returned to project card",
    )
    card_state = _outline_style(automation, f"[data-testid=open-project-{project_id}]")
    assert card_state["outlineStyle"] == "solid" and card_state["modality"] == "keyboard", card_state
    return project_id


def _verify_provider_dirty_modality(automation: harness.Automation, rd: RemoteDesktopSession, shot_dir: Path) -> None:
    """覆盖鼠标打开的未保存确认：打字不切换模态、指针态无焦点环、可信 Tab 显示焦点环"""
    rd.click_selector(automation, "[data-testid=workspace-settings-button]")
    dom.wait_selector(automation, "[data-testid=settings-modal]", "settings modal by pointer", visible=True)
    rd.click_selector(automation, "[data-testid=settings-nav-providers]")
    dom.wait_selector(automation, "[data-testid=providers-empty-add-button]", "providers empty add button", visible=True)
    rd.click_selector(automation, "[data-testid=providers-empty-add-button]")
    dom.wait_selector(automation, "[data-testid=providers-picker-preset-minimax]", "minimax preset option", visible=True)
    rd.click_selector(automation, "[data-testid=providers-picker-preset-minimax]")
    dom.wait_selector(automation, "[data-testid=provider-detail-form]", "provider detail by pointer", visible=True)
    rd.click_selector(automation, "[data-testid=providers-name-input]")
    rd.press_keycode(KEY_A)
    rd.press_keycode(KEY_A)
    typed = automation.eval(
        "return {value:document.querySelector('[data-testid=providers-name-input]')?.value??'',"
        "modality:document.documentElement.dataset.focusModality};"
    )
    assert typed["value"] and typed["modality"] == "pointer", typed
    rd.click_point(automation, 18.0, 18.0)
    harness.wait_for(
        automation,
        "return document.activeElement?.getAttribute('data-testid')==='providers-dirty-continue';",
        "dirty dialog initial focus",
    )
    pointer_state = automation.eval(
        "const a=document.activeElement;return {active:a?.getAttribute('data-testid'),"
        "modality:document.documentElement.dataset.focusModality,outline:getComputedStyle(a).outlineStyle};"
    )
    assert pointer_state == {"active": "providers-dirty-continue", "modality": "pointer", "outline": "none"}, pointer_state
    harness.capture_window(automation, shot_dir / "01-mouse-dirty-dialog-no-ring.png")

    rd.press_tab()
    harness.wait_for(
        automation,
        "return document.activeElement?.getAttribute('data-testid')==='providers-dirty-discard';",
        "trusted Tab on dirty dialog",
    )
    keyboard_state = automation.eval(
        "const a=document.activeElement;return {active:a?.getAttribute('data-testid'),"
        "modality:document.documentElement.dataset.focusModality,outline:getComputedStyle(a).outlineStyle};"
    )
    assert keyboard_state == {"active": "providers-dirty-discard", "modality": "keyboard", "outline": "solid"}, keyboard_state
    harness.capture_window(automation, shot_dir / "02-tab-dirty-dialog-ring.png")

    rd.press_keycode(KEY_ESC)
    dom.wait_selector(automation, "[data-testid=providers-dirty-dialog]", "dirty dialog closed by Escape", absent=True)
    assert dom.exists(automation, "[data-testid=settings-modal]")
    rd.click_point(automation, 18.0, 18.0)
    dom.wait_selector(automation, "[data-testid=providers-dirty-discard]", "dirty discard visible", visible=True)
    rd.click_selector(automation, "[data-testid=providers-dirty-discard]")
    dom.wait_selector(automation, "[data-testid=settings-modal]", "settings modal closed", absent=True)


def _verify_canvas_modality_and_stage_edge(
    automation: harness.Automation, rd: RemoteDesktopSession, project_id: str, media_dir: Path, shot_dir: Path
) -> None:
    dom.open_project(automation, project_id)
    dom.wait_selector(automation, "[data-testid=workspace]", "workspace opened")
    _verify_provider_dirty_modality(automation, rd, shot_dir)
    dom.click(automation, "[data-testid=zoom-level]")
    harness.wait_for(
        automation,
        "return Math.abs(Number(document.querySelector('[data-testid=workspace]').dataset.viewportZoom)-1)<0.01;",
        "zoom 1.0",
    )

    bright_path = write_png(media_dir / "bright.png", 1040, 640, (250, 250, 250))
    dark_path = write_png(media_dir / "dark.png", 1040, 640, (8, 9, 12))
    bright_id = dom.add_node_at(automation, "image", 140, 160)
    dark_id = dom.add_node_at(automation, "image", 460, 160)
    dom.import_node_media(automation, bright_id, bright_path)
    dom.import_node_media(automation, dark_id, dark_path)

    # 1 个代表画布控件：真实指针点击无环 vs 可信 Tab 显环
    rd.ensure_focus(automation)
    automation.eval(
        "const el=document.querySelector('[data-testid=zoom-fit]');if(!el)throw new Error('missing zoom-fit');"
        "if(document.activeElement===el)el.blur();el.scrollIntoView({block:'nearest',inline:'nearest'});return true;"
    )
    center = automation.eval(
        "const r=document.querySelector('[data-testid=zoom-fit]').getBoundingClientRect();"
        "return {x:r.left+r.width/2,y:r.top+r.height/2};"
    )
    rd.move_pointer(automation, float(center["x"]), float(center["y"]))
    harness.wait_for(automation, "return !!document.querySelector('[data-testid=zoom-fit]')?.matches(':hover');", "trusted pointer hover")
    clear_pointer_log(automation)
    rd.click_selector(automation, "[data-testid=zoom-fit]", button=BTN_LEFT)
    clicked = harness.wait_until(
        lambda: next((e for e in read_pointer_log(automation) if e["trusted"] and e["type"] == "click" and e["target"] == "zoom-fit"), None),
        "trusted pointer click on zoom-fit",
    )
    pointer_focus = automation.eval(
        "const el=document.querySelector('[data-testid=zoom-fit]');"
        "return {active:document.activeElement===el,"
        "modality:document.documentElement.dataset.focusModality??null,outline:getComputedStyle(el).outlineStyle};"
    )
    assert pointer_focus == {"active": True, "modality": "pointer", "outline": "none"}, (pointer_focus, clicked)
    tab_roundtrip(automation, rd, "[data-testid=zoom-fit]", "global focus")
    keyboard_focus = _outline_style(automation, "[data-testid=zoom-fit]")
    assert keyboard_focus == {"outlineStyle": "solid", "modality": "keyboard"}, keyboard_focus

    # 亮/暗帧边缘像素采样防 WebKitGTK 泄漏原生蓝色焦点环
    for key, nid, bright in (("bright", bright_id, True), ("dark", dark_id, False)):
        _open_viewer_card(automation, nid)
        dom.wait_dialog_settled(automation, "[aria-label=媒体查看器]", f"{key} viewer settled")
        harness.wait_for(
            automation,
            "const img=document.querySelector('[data-testid=media-viewer-stage] img');"
            "return !!img&&img.complete&&img.naturalWidth>0&&img.getBoundingClientRect().height>100;",
            f"{key} viewer image",
        )
        tab_roundtrip(automation, rd, "[data-testid=media-viewer-stage]", f"{key} stage")
        sample_stage_edge(automation, shot_dir / f"{key}-stage-focus.png", bright=bright)
        dom.close_viewer(automation)


def run(ctx: harness.SuiteContext) -> None:
    """运行域 8 桌面无头验收（单进程：可信输入模态、Shift+F10 焦点归还与亮/暗舞台边缘防蓝环）"""

    def flow(automation: harness.Automation, temp_path: Path, env: dict[str, str], _pid: int) -> None:
        shot_dir = ctx.artifacts_dir or (temp_path / "shots")
        shot_dir.mkdir(parents=True, exist_ok=True)
        dom.wait_selector(automation, "[data-testid=new-project-button]", "home page loaded")
        with RemoteDesktopSession(env) as rd:
            install_focus_probe(automation)
            project_id = _verify_home_tab_and_menu_focus(automation, rd)
            _verify_canvas_modality_and_stage_edge(automation, rd, project_id, temp_path / "focus-media", shot_dir)
        ctx.capture_scene(automation, "a11y-focus-rings.png")
        ctx.capture_screenshot(automation)
        dom.flush_pending(automation)
        automation.menu("文件", "退出 Kurobako")

    harness.run_in_desktop(ctx, "kb-a11y-", "a11y.log", flow)
