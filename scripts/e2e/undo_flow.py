"""统一项目撤销时间线跨功能桌面 E2E 流程与共享断言原语"""

from __future__ import annotations

import json
from pathlib import Path
import time
from typing import Any

from . import dom
from .harness import Automation, wait_for, wait_until
from .media_fixtures import write_png
from .remote_desktop import KEY_Y, KEY_Z, RemoteDesktopSession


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
        f"const d=document.querySelector('[data-testid=version-switch-dialog]'),vp=d.closest('.version-dialog-viewport'),"
        "bd=document.querySelector('.ui-dialog-backdrop.version-dialog-backdrop'),bds=bd?getComputedStyle(bd):null,"
        f"bdr=bd?.getBoundingClientRect(),sel=document.querySelector('[data-id=\"{node_id}\"] [data-version-selector]').getBoundingClientRect(),r=d.getBoundingClientRect();"
        "return {role:d.getAttribute('role'),labelledBy:d.getAttribute('aria-labelledby'),title:d.querySelector('.version-dialog-title')?.textContent??'',"
        "guards:vp.querySelectorAll('[data-base-ui-focus-guard]').length,containsActive:Boolean(d.contains(document.activeElement)),"
        "bdClass:bd?.className??'',bdBg:bds?.backgroundColor??'',bdBlur:bds?.backdropFilter??'',bdPtr:bds?.pointerEvents??'',"
        "bdRect:bdr?{l:bdr.left,t:bdr.top,r:bdr.right,b:bdr.bottom}:null,w:r.width,l:r.left,t:r.top,r:r.right,b:r.bottom,"
        "vw:window.innerWidth,vh:window.innerHeight,anchorDist:Math.min(Math.abs(r.top-sel.bottom),Math.abs(sel.top-r.bottom))};"
    )
    assert ds["role"] == "dialog" and ds["labelledBy"] and ds["title"] == f"切换至版本 V{version['version_number']}", ds
    assert ds["guards"] == 2 and ds["containsActive"] and ds["bdClass"] == "ui-dialog-backdrop version-dialog-backdrop", ds
    assert (
        ds["bdBg"] in ("rgba(8, 9, 12, 0.44)", "color(srgb 0.031373 0.035294 0.047059 / 0.44)")
        and ds["bdBlur"] in ("none", "")
        and ds["bdPtr"] == "auto"
    ), ds
    assert ds["bdRect"] == {"l": 0, "t": 0, "r": ds["vw"], "b": ds["vh"]} and ds["w"] <= 360 and ds["anchorDist"] <= 24, ds
    assert ds["l"] >= 0 and ds["t"] >= 0 and ds["r"] <= ds["vw"] and ds["b"] <= ds["vh"], ds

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


def verify_prompt_editor_local_undo_isolation(
    automation: Automation,
    project: str,
    node_id: str,
    env: dict[str, str],
    *,
    base_prompt: str,
    appended_prompt: str,
    expected_mode_label: str | None = None,
) -> None:
    dom.open_config(automation, node_id)
    dom.set_prompt(automation, base_prompt)
    dom.wait_config(automation, node_id, lambda d: dom.config_prompt_text(d) == base_prompt, "prompt base")
    time.sleep(0.65)
    dom.append_prompt(automation, appended_prompt)
    full_prompt = base_prompt + appended_prompt
    dom.wait_config(automation, node_id, lambda d: dom.config_prompt_text(d) == full_prompt, "prompt append")
    undo_before = dom.mygo_call(automation, "Undo.State", project)
    edges_before = sorted(dom.canvas_edges(automation))
    wait_undo_notice_absent(automation, "prior undo notice dismissed")
    with RemoteDesktopSession(env) as rd:
        for _ in range(3):
            if automation.eval("return document.hasFocus();"):
                break
            rd.press_tab()
            time.sleep(0.15)
        automation.eval("document.querySelector('[data-testid=node-configuration-dock] [data-testid=configuration-prompt-input]')?.focus();return true;")
        rd.press_keycode(KEY_Z, ctrl=True)
        dom.wait_config(automation, node_id, lambda d: dom.config_prompt_text(d) == base_prompt, "prompt undo")
        rd.press_keycode(KEY_Z, ctrl=True, shift=True)
        dom.wait_config(automation, node_id, lambda d: dom.config_prompt_text(d) == full_prompt, "prompt redo via Ctrl+Shift+Z")
        rd.press_keycode(KEY_Z, ctrl=True)
        dom.wait_config(automation, node_id, lambda d: dom.config_prompt_text(d) == base_prompt, "prompt second undo")
        rd.press_keycode(KEY_Y, ctrl=True)
        dom.wait_config(automation, node_id, lambda d: dom.config_prompt_text(d) == full_prompt, "prompt redo via Ctrl+Y")
        for _ in range(4):
            rd.press_keycode(KEY_Z, ctrl=True)
        time.sleep(0.5)
        state = dom.mygo_call(automation, "Undo.State", project)
        for key in ("depth", "head_command_id", "redo_depth", "next_redo_kind"):
            assert state.get(key) == undo_before.get(key), (key, state, undo_before)
        assert sorted(dom.canvas_edges(automation)) == edges_before
        if expected_mode_label is not None:
            assert dom.text_of(automation, ".configuration-mode-tabs button.is-active") == expected_mode_label
        assert not dom.exists(automation, "[data-testid=canvas-notice]")
        for _ in range(3):
            rd.press_keycode(KEY_Y, ctrl=True)
        rd.press_keycode(KEY_Z, ctrl=True, shift=True)
        time.sleep(0.5)
        state = dom.mygo_call(automation, "Undo.State", project)
        for key in ("depth", "head_command_id", "redo_depth", "next_redo_kind"):
            assert state.get(key) == undo_before.get(key), (key, state, undo_before)
        assert not dom.exists(automation, "[data-testid=canvas-notice]")
        for _ in range(4):
            rd.press_keycode(KEY_Y, ctrl=True)
    dom.wait_config(automation, node_id, lambda d: dom.config_prompt_text(d) == full_prompt, "prompt redo after exhaustion")
    dom.close_config(automation)
    dom.flush_pending(automation)


def verify_empty_media_first_fill_undo(automation: Automation, project: str, temp_path: Path) -> None:
    node = dom.add_node(automation, "image")
    before = dom.get_node(automation, node)
    assert before["current_asset_id"] == "" and before["type_locked"] is False and before["name_is_auto"] is True, before
    sample = write_png(temp_path / "empty-first-fill.png", 320, 180, (88, 132, 164))
    asset_id = dom.import_node_media(automation, node, sample)
    filled = dom.get_node(automation, node)
    assert filled["current_asset_id"] == asset_id and filled["type_locked"] is True and filled["name_is_auto"] is True, filled
    assert filled["name"] == "empty-first-fill", filled
    state = dom.mygo_call(automation, "Undo.State", project)
    assert state["next_kind"] == "node_content" and state["can_undo"] is True, state
    dom.canvas_key(automation, "z", control=True)
    wait_for(
        automation,
        f"const n=await window.mygo.call('Nodes.GetNode',{json.dumps(node)});return n.current_asset_id===''&&n.type_locked===false&&n.name_is_auto===true&&n.name==={json.dumps(before['name'])};",
        "empty media first fill undo restores empty node",
    )
    assert dom.exists(automation, f'[data-id="{node}"]'), "first undo must keep empty node"
    state = dom.mygo_call(automation, "Undo.State", project)
    assert state["next_kind"] == "create_node", state
    wait_clickable_undo_notice(automation, f"已撤销：{before['name']} · 替换节点内容", "empty media first fill undo notice")
    dom.canvas_key(automation, "z", control=True)
    wait_for(automation, f"return !document.querySelector('[data-id=\"{node}\"]');", "empty media node creation undone on second undo")
    wait_for(
        automation,
        "const n=document.querySelector('[data-testid=canvas-notice]');return n?.getAttribute('role')==='status'&&n.textContent.includes('已撤销：创建节点');",
        "empty media node creation undo notice",
    )


def verify_canvas_redo_shortcuts(
    automation: Automation,
    project: str,
    node_id: str,
    node_name: str,
    before_undo: dict[str, Any],
    after_drag: dict[str, Any],
    rd: RemoteDesktopSession,
) -> None:
    # 真实 Ctrl+Shift+Z / Ctrl+Y 触发画布重做，点击重做轻提示居中选中且不展开面板
    for _ in range(4):
        if automation.eval("return document.hasFocus();"):
            break
        rd.press_tab()
        time.sleep(0.15)
    automation.eval(
        "const canvas=document.querySelector('.ticket-canvas');canvas.focus();"
        "window.__redoKeyProbe=[];"
        "window.__redoKeyProbeListener=e=>{"
        "if(!['z','y'].includes(String(e.key).toLowerCase()))return;"
        "window.__redoKeyProbe.push({key:String(e.key).toLowerCase(),ctrl:e.ctrlKey,shift:e.shiftKey,"
        "alt:e.altKey,meta:e.metaKey,trusted:e.isTrusted,prevented:e.defaultPrevented});};"
        "window.addEventListener('keydown',window.__redoKeyProbeListener);return true;"
    )
    after_drag_entry = next(e for e in after_drag["nodes"] if e["node"]["id"] == node_id)
    before_drag_entry = next(e for e in before_undo["nodes"] if e["node"]["id"] == node_id)
    assert (after_drag_entry["x"], after_drag_entry["y"]) != (before_drag_entry["x"], before_drag_entry["y"]), (before_drag_entry, after_drag_entry)
    redo_expected_notice = f"已重做：{node_name} · 移动节点"
    rd.press_keycode(KEY_Z, ctrl=True, shift=True)
    wait_for(
        automation,
        f"const c=await window.mygo.call('Projects.GetCanvas',{json.dumps(project)}),e=c.nodes.find(v=>v.node.id==={json.dumps(node_id)});"
        f"return Boolean(e)&&Math.abs(e.x-{after_drag_entry['x']})<0.01&&Math.abs(e.y-{after_drag_entry['y']})<0.01&&e.z_index==={after_drag_entry['z_index']};",
        "Ctrl+Shift+Z redo restores dragged position",
    )
    wait_for(
        automation,
        f"const n=document.querySelector('[data-testid=canvas-notice]');return n?.tagName==='BUTTON'&&n.textContent.includes({json.dumps(redo_expected_notice)});",
        "redo Ctrl+Shift+Z notice",
    )
    probe = automation.eval("return window.__redoKeyProbe.slice();")
    assert any(
        e["key"] == "z" and e["ctrl"] and e["shift"] and e["trusted"] and e["prevented"]
        for e in probe
    ), probe
    verify_notice_click_after_pan(
        automation, node_id, redo_expected_notice, rd, open_config=False, label="move redo notice click"
    )

    automation.eval("document.querySelector('.ticket-canvas').focus();return true;")
    rd.press_keycode(KEY_Z, ctrl=True)
    wait_for(
        automation,
        f"const c=await window.mygo.call('Projects.GetCanvas',{json.dumps(project)}),e=c.nodes.find(v=>v.node.id==={json.dumps(node_id)});"
        f"return Boolean(e)&&Math.abs(e.x-{before_drag_entry['x']})<0.01&&Math.abs(e.y-{before_drag_entry['y']})<0.01;",
        "Ctrl+Z undo before Ctrl+Y redo",
    )
    rd.press_keycode(KEY_Y, ctrl=True)
    wait_for(
        automation,
        f"const c=await window.mygo.call('Projects.GetCanvas',{json.dumps(project)}),e=c.nodes.find(v=>v.node.id==={json.dumps(node_id)});"
        f"return Boolean(e)&&Math.abs(e.x-{after_drag_entry['x']})<0.01&&Math.abs(e.y-{after_drag_entry['y']})<0.01;",
        "Ctrl+Y redo restores dragged position",
    )
    wait_for(
        automation,
        f"const n=document.querySelector('[data-testid=canvas-notice]');return n?.tagName==='BUTTON'&&n.textContent.includes({json.dumps(redo_expected_notice)});",
        "redo Ctrl+Y notice",
    )
    probe = automation.eval("return window.__redoKeyProbe.slice();")
    assert any(
        e["key"] == "y" and e["ctrl"] and not e["shift"] and e["trusted"] and e["prevented"]
        for e in probe
    ), probe
    automation.eval(
        "window.removeEventListener('keydown',window.__redoKeyProbeListener);"
        "delete window.__redoKeyProbe;delete window.__redoKeyProbeListener;return true;"
    )
    rd.press_keycode(KEY_Z, ctrl=True)
    wait_for(
        automation,
        f"const c=await window.mygo.call('Projects.GetCanvas',{json.dumps(project)}),e=c.nodes.find(v=>v.node.id==={json.dumps(node_id)});"
        f"return Boolean(e)&&Math.abs(e.x-{before_drag_entry['x']})<0.01&&Math.abs(e.y-{before_drag_entry['y']})<0.01;",
        "Ctrl+Z restores pre-redo state",
    )
    dom.flush_pending(automation)


def verify_text_editor_local_undo_isolation(
    automation: Automation, project: str, text_node: str, env: dict[str, str], *, typed_text: str = "剧本初稿"
) -> None:
    undo_before = dom.mygo_call(automation, "Undo.State", project)
    wait_undo_notice_absent(automation, "prior undo notice dismissed")
    dom.type_in_editor(automation, typed_text)
    with RemoteDesktopSession(env) as rd:
        for _ in range(4):
            if automation.eval("return document.hasFocus();"):
                break
            rd.press_tab()
            time.sleep(0.15)
        rd.click_selector(automation, ".text-editor-window .tiptap")
        automation.eval("document.querySelector('.text-editor-window .tiptap')?.focus();return true;")
        rd.press_keycode(KEY_Z, ctrl=True)
        wait_for(automation, f"return !document.querySelector('.text-editor-window .tiptap')?.innerText.includes({json.dumps(typed_text)});", "editor-local undo")
        rd.press_keycode(KEY_Z, ctrl=True, shift=True)
        wait_for(automation, f"return document.querySelector('.text-editor-window .tiptap')?.innerText.includes({json.dumps(typed_text)});", "editor-local redo via Ctrl+Shift+Z")
        rd.press_keycode(KEY_Z, ctrl=True)
        wait_for(automation, f"return !document.querySelector('.text-editor-window .tiptap')?.innerText.includes({json.dumps(typed_text)});", "editor second local undo")
        rd.press_keycode(KEY_Y, ctrl=True)
        wait_for(automation, f"return document.querySelector('.text-editor-window .tiptap')?.innerText.includes({json.dumps(typed_text)});", "editor-local redo via Ctrl+Y")
        rd.press_keycode(KEY_Z, ctrl=True)
        wait_for(automation, f"return !document.querySelector('.text-editor-window .tiptap')?.innerText.includes({json.dumps(typed_text)});", "editor third local undo")
        for _ in range(4):
            rd.press_keycode(KEY_Z, ctrl=True)
        time.sleep(0.15)
        assert not dom.exists(automation, "[data-testid=canvas-notice]"), "local undo must not trigger project undo notice"
        state = dom.mygo_call(automation, "Undo.State", project)
        # 编辑器防抖保存可能登记新的 text_body 步骤，但本地撤销不得消耗项目栈或产生重做栈
        assert state["depth"] >= undo_before["depth"], (state, undo_before)
        for key in ("redo_depth", "next_redo_kind"):
            assert state.get(key) == undo_before.get(key), (key, state, undo_before)
        assert dom.exists(automation, ".text-editor-window") and dom.exists(automation, f'[data-id="{text_node}"]'), "local undo must not penetrate canvas"
        rd.press_keycode(KEY_Y, ctrl=True)
        wait_for(automation, f"return document.querySelector('.text-editor-window .tiptap')?.innerText.includes({json.dumps(typed_text)});", "editor-local redo before exhaustion")
        for _ in range(3):
            rd.press_keycode(KEY_Y, ctrl=True)
        rd.press_keycode(KEY_Z, ctrl=True, shift=True)
        time.sleep(0.15)
        assert not dom.exists(automation, "[data-testid=canvas-notice]"), "exhausted local redo must not trigger project redo notice"
        state = dom.mygo_call(automation, "Undo.State", project)
        assert state["depth"] >= undo_before["depth"], (state, undo_before)
        for key in ("redo_depth", "next_redo_kind"):
            assert state.get(key) == undo_before.get(key), (key, state, undo_before)
        rd.press_keycode(KEY_Z, ctrl=True)
        wait_for(automation, f"return !document.querySelector('.text-editor-window .tiptap')?.innerText.includes({json.dumps(typed_text)});", "editor restores empty after redo isolation")


def verify_prompt_editing_session_and_undo_notice(
    automation: Automation, project: str, env: dict[str, str], provider_id: str
) -> None:
    node = dom.add_node_at(automation, "image", 360, 230)
    dom.open_config(automation, node)
    dom.choose_model(automation, provider_id, "image-01")
    dom.set_prompt(automation, "整段撤回基线")
    dom.wait_config(automation, node, lambda d: dom.config_prompt_text(d) == "整段撤回基线", "session baseline prompt")
    dom.close_config(automation)
    dom.flush_pending(automation)
    base_state = dom.mygo_call(automation, "Undo.State", project)

    # 打字期间防抖自动保存只落盘草稿不入撤销栈
    dom.open_config(automation, node)
    dom.set_prompt(automation, "整段撤回第一段")
    dom.wait_config(automation, node, lambda d: dom.config_prompt_text(d) == "整段撤回第一段", "session draft first segment")
    time.sleep(0.65)
    dom.append_prompt(automation, "第二段")
    dom.wait_config(automation, node, lambda d: dom.config_prompt_text(d) == "整段撤回第一段第二段", "session draft second segment")
    draft_state = dom.mygo_call(automation, "Undo.State", project)
    assert draft_state["depth"] == base_state["depth"] and draft_state["head_command_id"] == base_state["head_command_id"], (draft_state, base_state)

    # 关闭面板提交整段提示词编辑会话为单条撤销步骤
    dom.close_config(automation)
    dom.flush_pending(automation)
    wait_for(
        automation,
        f"const s=await window.mygo.call('Undo.State',{json.dumps(project)});return s.depth==={base_state['depth'] + 1}&&s.head_command_id!=={json.dumps(base_state.get('head_command_id', ''))};",
        "prompt session single undo step",
    )

    # 重开面板保留整段文本，外部按 Ctrl+Z 整段撤回并刷新编辑器
    dom.open_config(automation, node)
    wait_for(
        automation,
        "const ed=document.querySelector('[data-testid=node-configuration-dock] [data-testid=configuration-prompt-input]')?.editor;"
        "return Boolean(ed&&ed.isEditable);",
        "reopened prompt editor editable",
    )
    assert dom.prompt_text(automation) == "整段撤回第一段第二段", dom.prompt_text(automation)
    dom.press_key(automation, "[data-testid=node-configuration-dock]", "z", control=True, focus=True)
    dom.wait_config(automation, node, lambda d: dom.config_prompt_text(d) == "整段撤回基线", "reopened prompt session undo")
    wait_until(lambda: dom.prompt_text(automation) == "整段撤回基线", "reopened prompt editor refreshed after project undo")
    wait_clickable_undo_notice(automation, "编辑节点配置", "reopened prompt undo notice")

    # 撤回已关闭面板节点的配置修改后，点击整条轻提示居中、选中并展开其生成面板
    select_image_aspect_ratio(automation, "4:3")
    dom.wait_config(automation, node, lambda d: d["params"].get("aspect_ratio") == "4:3", "notice config edit")
    dom.wait_config_idle(automation)
    dom.close_config(automation)
    dom.flush_pending(automation)
    node_name = dom.get_node(automation, node)["name"]
    dom.deselect_canvas(automation)
    dom.pan_canvas(automation, 160, 110)
    wait_for(
        automation,
        "const w=document.querySelector('[data-testid=workspace]');return Math.abs(Number(w.dataset.viewportX))>50&&Math.abs(Number(w.dataset.viewportY))>30;",
        "viewport offset before config undo",
    )
    viewport_before = dom.read_viewport(automation)
    wait_undo_notice_absent(automation, "prior prompt undo notice dismissed", timeout=4.0)
    expected_notice = f"已撤销：{node_name} · 编辑节点配置"
    with RemoteDesktopSession(env) as rd:
        rd.calibrate_pointer(automation)
        dom.canvas_key(automation, "z", control=True)
        dom.wait_config(automation, node, lambda d: d["params"].get("aspect_ratio") == "16:9", "notice config undo restored")
        wait_clickable_undo_notice(automation, expected_notice, "config undo clickable notice pill")
        assert not dom.exists(automation, "[data-testid=node-configuration-dock]"), "Ctrl+Z must not open panel before clicking notice"
        viewport_after_undo = dom.read_viewport(automation)
        assert all(abs(a - b) < 0.01 for a, b in zip(viewport_after_undo, viewport_before)), (viewport_after_undo, viewport_before)
        click_undo_notice_and_verify(
            automation,
            node,
            expected_notice,
            open_config=True,
            label="config undo notice click",
            rd=rd,
            viewport_before=viewport_before,
        )
    dom.close_config(automation)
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
