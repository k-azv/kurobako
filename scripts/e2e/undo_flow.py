"""统一项目撤销时间线跨功能桌面 E2E 流程与共享断言原语"""

from __future__ import annotations

import json
import time
from typing import Any

from . import dom
from .harness import Automation, wait_for, wait_until
from .remote_desktop import KEY_Z, RemoteDesktopSession


def el_click(automation: Automation, selector: str) -> None:
    automation.eval(
        f"const el=document.querySelector({json.dumps(selector)});if(!el)throw new Error('missing '+{json.dumps(selector)});el.click();return true;"
    )


def select_image_aspect_ratio(automation: Automation, label: str) -> None:
    dom.click(automation, "[data-testid=configuration-parameters-trigger]")
    dom.wait_selector(automation, "[data-testid=configuration-parameter-popover]", "image parameter popover")
    dom.select_option(automation, "[data-testid=configuration-parameter-aspect_ratio]", label)
    if dom.exists(automation, "[data-testid=configuration-parameter-popover]"):
        dom.click(automation, "[data-testid=configuration-parameters-trigger]")
        dom.wait_selector(automation, "[data-testid=configuration-parameter-popover]", "image parameter popover close", absent=True)


def switch_version(
    automation: Automation,
    node_id: str,
    version: dict[str, Any],
    apply_config: bool,
    label: str,
    preview_fragments: tuple[str, ...] = (),
    *,
    expect_preview: bool = True,
) -> None:
    if not dom.exists(automation, f"[data-testid=version-strip-{node_id}]"):
        dom.click(automation, f"[data-testid=version-trigger-{node_id}]")
        dom.wait_selector(automation, f"[data-testid=version-strip-{node_id}]", f"version strip {node_id}")
    el_click(automation, f'[data-version-id="{version["id"]}"] .version-thumbnail-select')
    dom.wait_selector(automation, "[data-testid=version-switch-apply-checkbox]", f"{label} dialog")
    ds = automation.eval(
        "const d=document.querySelector('[data-testid=version-switch-dialog]');"
        "return {role:d.getAttribute('role'),labelledBy:d.getAttribute('aria-labelledby'),"
        "title:d.querySelector('.version-dialog-title')?.textContent??'',"
        "containsActive:Boolean(d.contains(document.activeElement))};"
    )
    assert ds["role"] == "dialog" and ds["labelledBy"] and ds["title"] == f"切换至版本 V{version['version_number']}", ds
    assert ds["containsActive"], ds

    checked = bool(automation.eval("return document.querySelector('[data-testid=version-switch-apply-checkbox]').getAttribute('aria-checked') === 'true';"))
    assert automation.eval("const cb=document.querySelector('[data-testid=version-switch-apply-checkbox]');return cb?.parentElement?.querySelector('label')?.textContent?.trim();") == "同时应用此版本配置"
    assert not checked or apply_config, f"{label} unexpectedly defaulted to apply_config=True"
    if apply_config and not checked:
        el_click(automation, "[data-testid=version-switch-apply-checkbox]")
        wait_for(automation, "return document.querySelector('[data-testid=version-switch-apply-checkbox]').getAttribute('aria-checked') === 'true';", f"{label} checked")
    if apply_config:
        summary_cond = (
            "Boolean(d?.querySelector('.config-overwrite-summary'))" if expect_preview else "true"
        )
        wait_for(
            automation,
            "const d=document.querySelector('[data-testid=version-switch-dialog]'),c=document.querySelector('[data-testid=version-switch-confirm]');"
            "return Boolean(d)&&d.contains(document.activeElement)&&Boolean(c)&&!c.disabled&&c.getAttribute('aria-busy')!=='true'&&"
            f"!document.querySelector('[data-testid=config-overwrite-dialog]')&&{summary_cond};",
            f"{label} inline preview",
            timeout=20.0,
        )
        if expect_preview:
            preview = automation.eval(
                "const s=document.querySelector('[data-testid=version-switch-dialog] .config-overwrite-summary');"
                "return {src:s.querySelector('.config-overwrite-source')?.textContent?.trim()??'',txt:s.textContent??'',wires:s.querySelector('.config-overwrite-wires')?.textContent?.trim()??''};"
            )
            assert f"版本 V{version['version_number']}" in preview["src"] and "当前" in preview["txt"] and "应用后" in preview["txt"] and "保留当前画布连线" in preview["wires"], preview
            for frag in preview_fragments:
                assert frag in preview["txt"], (frag, preview)
    dom.click(automation, "[data-testid=version-switch-confirm]")
    dom.wait_selector(automation, "[data-testid=version-switch-apply-checkbox]", f"{label} close", absent=True)
    wait_until(
        lambda: (n := dom.get_node(automation, node_id))["selected_version_id"] == version["id"] and n["current_asset_id"] == version["output_asset_id"],
        f"{label} selected",
        timeout=20.0,
    )


def wait_receipt_icon_label(automation: Automation, text: str, undo_label: str, label: str) -> None:
    wait_for(
        automation,
        f"const n=document.querySelector('[data-testid=config-apply-notice]'),b=n?.querySelector('[data-testid=undo-config-apply]');"
        f"return Boolean(n&&n.textContent.includes({json.dumps(text)})&&b&&b.getAttribute('aria-label')==={json.dumps(undo_label)}&&"
        f"b.getAttribute('title')==={json.dumps(undo_label)}&&b.textContent.trim()===''&&!!b.querySelector('svg'));",
        label,
    )


def wait_clickable_undo_notice(automation: Automation, expected_text: str, label: str) -> None:
    wait_for(
        automation,
        f"const n=document.querySelector('[data-testid=canvas-notice]');"
        f"return n?.tagName==='BUTTON'&&n.textContent.includes({json.dumps(expected_text)})&&n.querySelectorAll('button,[role=button]').length===0;",
        label,
    )


def wait_undo_notice_absent(automation: Automation, label: str, *, timeout: float = 5.0) -> None:
    wait_for(automation, "return !document.querySelector('[data-testid=canvas-notice]');", label, timeout=timeout)


def capture_layout_events(automation: Automation) -> None:
    automation.eval(
        "window.__layoutEvents=[];"
        "window.__stopLayoutEvents=window.mygo.on('resourceChanged',ev=>{"
        "if(ev.resource==='canvas-layout'||ev.resource==='project')window.__layoutEvents.push(ev);});return true;"
    )


def assert_layout_event(automation: Automation, project_id: str, node_id: str) -> int:
    wait_for(automation, "return window.__layoutEvents.length>0;", "layout notification")
    events = automation.eval(
        "window.__stopLayoutEvents();const e=window.__layoutEvents;delete window.__stopLayoutEvents;delete window.__layoutEvents;return e;"
    )
    assert len(events) == 1, events
    event = events[0]
    revision = event.get("revision")
    assert (
        event.get("resource") == "canvas-layout"
        and event.get("id") == project_id
        and event.get("kind") == "updated"
        and event.get("layout") == {"node_ids": [node_id]}
        and type(revision) is int
        and revision > 0
    ), events
    return revision


def _centered_on_node_script(node_id: str, tolerance: float) -> str:
    return (
        f"const n=document.querySelector('.react-flow__node[data-id=\"{node_id}\"]')?.getBoundingClientRect(),"
        "rf=document.querySelector('.react-flow')?.getBoundingClientRect();"
        f"return Boolean(n&&rf)&&Math.abs((n.left+n.width/2)-(rf.left+rf.width/2))<={tolerance}&&"
        f"Math.abs((n.top+n.height/2)-(rf.top+rf.height/2))<={tolerance};"
    )


def click_undo_notice_and_verify(
    automation: Automation,
    node_id: str,
    expected_text: str,
    *,
    open_config: bool,
    label: str,
    rd: RemoteDesktopSession | None = None,
    viewport_before: tuple[float, float, float] | None = None,
) -> None:
    wait_clickable_undo_notice(automation, expected_text, label)
    if rd is not None:
        rd.click_selector(automation, "[data-testid=canvas-notice]")
    else:
        dom.click(automation, "[data-testid=canvas-notice]")
    dom.wait_selector(automation, "[data-testid=canvas-notice]", f"{label} dismissed", absent=True)
    dock_cond = (
        f"d?.dataset.nodeId==={json.dumps(node_id)}&&d.dataset.readOnly==='false'"
        if open_config
        else "!d"
    )
    wait_for(automation, f"const d=document.querySelector('[data-testid=node-configuration-dock]');return {dock_cond};", f"{label} panel state")
    wait_for(automation, f"return document.querySelector('.react-flow__node[data-id=\"{node_id}\"]')?.classList.contains('selected')===true;", f"{label} selects node")
    wait_for(automation, _centered_on_node_script(node_id, 3.0), f"{label} centers camera", timeout=5.0)
    time.sleep(0.35)
    assert automation.eval(_centered_on_node_script(node_id, 3.0)), f"{label} camera center did not settle"
    if viewport_before is not None:
        after = dom.read_viewport(automation)
        assert abs(after[0] - viewport_before[0]) > 20 or abs(after[1] - viewport_before[1]) > 20, (after, viewport_before)


def verify_notice_click_after_pan(
    automation: Automation,
    node_id: str,
    expected_text: str,
    rd: RemoteDesktopSession,
    *,
    open_config: bool,
    label: str,
    pan: tuple[int, int] = (130, 85),
    min_viewport: tuple[float, float] = (40.0, 25.0),
) -> None:
    wait_clickable_undo_notice(automation, expected_text, f"{label} pill")
    if not open_config:
        assert not dom.exists(automation, "[data-testid=node-configuration-dock]"), "Ctrl+Z must not open panel before clicking notice"
    dom.deselect_canvas(automation)
    dom.pan_canvas(automation, pan[0], pan[1])
    wait_for(
        automation,
        f"const w=document.querySelector('[data-testid=workspace]');return Math.abs(Number(w.dataset.viewportX))>{min_viewport[0]}&&Math.abs(Number(w.dataset.viewportY))>{min_viewport[1]};",
        f"{label} viewport offset",
    )
    viewport_before = dom.read_viewport(automation)
    click_undo_notice_and_verify(
        automation, node_id, expected_text, open_config=open_config, label=label, rd=rd, viewport_before=viewport_before
    )


def click_receipt_undo_and_wait_notice(automation: Automation, notice_text: str, label: str) -> None:
    dom.click(automation, "[data-testid=undo-config-apply]")
    dom.wait_selector(automation, "[data-testid=config-apply-notice]", f"{label} receipt cleared", absent=True)
    wait_for(automation, f"return document.querySelector('[data-testid=canvas-notice]')?.textContent.includes({json.dumps(notice_text)});", f"{label} notice")


def verify_canvas_redo_shortcuts(
    automation: Automation,
    project: str,
    node_id: str,
    node_name: str,
    before_undo: dict[str, Any],
    after_drag: dict[str, Any],
    rd: RemoteDesktopSession,
) -> None:
    """单次 Ctrl+Shift+Z 画布重做烟测，随后还原回撤销前基线"""
    for _ in range(4):
        if automation.eval("return document.hasFocus();"):
            break
        rd.press_tab()
        time.sleep(0.15)
    after_drag_entry = next(e for e in after_drag["nodes"] if e["node"]["id"] == node_id)
    before_drag_entry = next(e for e in before_undo["nodes"] if e["node"]["id"] == node_id)
    assert (after_drag_entry["x"], after_drag_entry["y"]) != (before_drag_entry["x"], before_drag_entry["y"])
    automation.eval("document.querySelector('.ticket-canvas').focus();return true;")
    rd.press_keycode(KEY_Z, ctrl=True, shift=True)
    wait_for(
        automation,
        f"const c=await window.mygo.call('Projects.GetCanvas',{json.dumps(project)}),e=c.nodes.find(v=>v.node.id==={json.dumps(node_id)});"
        f"return Boolean(e)&&Math.abs(e.x-({after_drag_entry['x']}))<0.01&&Math.abs(e.y-({after_drag_entry['y']}))<0.01&&e.z_index==={after_drag_entry['z_index']};",
        "Ctrl+Shift+Z redo restores dragged position",
    )
    wait_clickable_undo_notice(automation, f"已重做：{node_name} · 移动节点", "redo Ctrl+Shift+Z notice")
    rd.press_keycode(KEY_Z, ctrl=True)
    wait_for(
        automation,
        f"const c=await window.mygo.call('Projects.GetCanvas',{json.dumps(project)}),e=c.nodes.find(v=>v.node.id==={json.dumps(node_id)});"
        f"return Boolean(e)&&Math.abs(e.x-({before_drag_entry['x']}))<0.01&&Math.abs(e.y-({before_drag_entry['y']}))<0.01;",
        "Ctrl+Z restores pre-redo state",
    )
    dom.flush_pending(automation)


def verify_panel_undo_after_version_switch(
    automation: Automation,
    node_id: str,
    v1: dict[str, Any],
    v2: dict[str, Any],
    *,
    ref_asset: str,
    ref_name: str,
    base_prompt: str = "版本二提示词",
    target_prompt: str = "版本一提示词",
    edited_aspect_ratio: str = "4:3",
    target_aspect_ratio: str = "16:9",
) -> None:
    select_image_aspect_ratio(automation, edited_aspect_ratio)
    dom.wait_config(automation, node_id, lambda d: d["params"].get("aspect_ratio") == edited_aspect_ratio, "image aspect ratio edit")
    switch_version(
        automation,
        node_id,
        v1,
        True,
        "coupled switch v1 over edited param",
        (base_prompt, target_prompt, ref_name, "新增独立素材"),
    )
    switched = dom.get_config(automation, node_id)
    assert dom.config_prompt_text(switched) == target_prompt and switched["params"].get("aspect_ratio") == target_aspect_ratio, switched
    assert any(r["kind"] == "independent_asset" and r["asset_id"] == ref_asset for r in switched["references"]), switched
    wait_receipt_icon_label(
        automation,
        f"已切换至 V{v1['version_number']} 并应用配置",
        "撤销版本切换与配置应用",
        "combined version switch receipt copy and icon button",
    )
    dom.press_key(automation, "[data-testid=node-configuration-dock]", "z", control=True, focus=True)
    wait_until(
        lambda: (node_now := dom.get_node(automation, node_id))["selected_version_id"] == v2["id"]
        and dom.config_prompt_text(cfg_now := dom.get_config(automation, node_id)) == base_prompt
        and cfg_now["params"].get("aspect_ratio") == edited_aspect_ratio
        and all(r["kind"] != "independent_asset" for r in cfg_now["references"]),
        "panel undo reverts version switch preserving edited param",
        timeout=20.0,
    )
    wait_for(automation, "return !document.querySelector('[data-testid=config-apply-notice]');", "receipt cleared by panel undo")
    wait_clickable_undo_notice(automation, "切换版本并应用配置", "panel undo notice")


def verify_receipt_redo_shortcut_loop(
    automation: Automation,
    node_id: str,
    target_version: dict[str, Any],
    target_prompt: str,
    independent_asset_id: str,
    base_version: dict[str, Any],
    base_prompt: str,
    base_aspect_ratio: str,
    env: dict[str, str],
) -> None:
    """回执定向撤销后条目进入 Redo 栈：合法焦点按快捷键重做并验证版本配置恢复、可点击轻提示与基线还原"""
    dom.close_config(automation)
    with RemoteDesktopSession(env) as rd:
        for _ in range(3):
            if automation.eval("return document.hasFocus();"):
                break
            rd.press_tab()
            time.sleep(0.15)
        automation.eval("document.querySelector('.ticket-canvas').focus();return true;")
        rd.press_keycode(KEY_Z, ctrl=True, shift=True)
        wait_until(
            lambda: dom.get_node(automation, node_id)["selected_version_id"] == target_version["id"]
            and dom.get_node(automation, node_id)["current_asset_id"] == target_version["output_asset_id"]
            and dom.config_prompt_text(cfg := dom.get_config(automation, node_id)) == target_prompt
            and any(r["kind"] == "independent_asset" and r["asset_id"] == independent_asset_id for r in cfg["references"]),
            "receipt redo shortcut restores version and config",
            timeout=20.0,
        )
        wait_for(
            automation,
            "const n=document.querySelector('[data-testid=canvas-notice]');"
            "return Boolean(n)&&n.tagName==='BUTTON'&&n.textContent.includes('已重做：')&&"
            "n.textContent.includes('切换版本并应用配置')&&!document.querySelector('[data-testid=config-apply-notice]');",
            "receipt redo shortcut clickable notice without receipt",
        )
        click_undo_notice_and_verify(
            automation,
            node_id,
            "切换版本并应用配置",
            open_config=True,
            label="receipt redo notice",
            rd=rd,
        )
    dom.close_config(automation)
    dom.canvas_key(automation, "z", control=True)
    wait_until(
        lambda: dom.get_node(automation, node_id)["selected_version_id"] == base_version["id"]
        and dom.config_prompt_text(cfg := dom.get_config(automation, node_id)) == base_prompt
        and cfg["params"].get("aspect_ratio") == base_aspect_ratio
        and all(r["kind"] != "independent_asset" for r in cfg["references"]),
        "restore baseline after redo closed loop",
        timeout=20.0,
    )
