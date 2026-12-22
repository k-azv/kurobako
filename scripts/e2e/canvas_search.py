"""真实桌面可信键盘验证画布节点搜索：Ctrl+F 首定位、多结果循环、线性过渡缩放恒定、高亮描边、Escape 交焦与窄短视口布局"""

from __future__ import annotations

import json
import os
from pathlib import Path
import re
import time
from typing import Any

from .dom import (
    add_node,
    click,
    close_config,
    create_project,
    exists,
    flush_pending,
    mygo_call,
    node_context,
    read_viewport,
    real_click,
    set_input,
    wait_selector,
    wait_viewport_stable,
)
from .harness import (
    Automation,
    SuiteContext,
    isolated_desktop,
    launch_and_run,
    make_app_env,
    wait_for,
)
from .remote_desktop import (
    KEY_A,
    KEY_ENTER,
    KEY_ESC,
    KEY_F,
    KEY_O,
    KEY_R,
    KEY_SPACE,
    KEY_U,
    RemoteDesktopSession,
)


def _alpha_of(color: str) -> float | None:
    match = re.search(r"rgba?\(([^)]+)\)", color)
    if not match:
        return None
    parts = [part.strip() for part in match.group(1).split(",")]
    return 1.0 if len(parts) < 4 else float(parts[3])


def _assert_search_outline(style: dict[str, Any], label: str, *, width: str, offset: str, alpha: float) -> None:
    assert style["outlineStyle"] == "solid", (label, style)
    assert style["outlineWidth"] == width, (label, style)
    assert style["outlineOffset"] == offset, (label, style)
    assert "244, 246, 250" in style["outlineColor"], (label, style)
    actual_alpha = _alpha_of(style["outlineColor"])
    assert actual_alpha is not None and abs(actual_alpha - alpha) < 0.03, (label, style)


def _rename_node_for_search(automation: Automation, nid: str, name: str) -> None:
    node_context(automation, nid, "node-context-rename")
    selector = f"[data-testid=node-name-input-floating-{nid}]"
    wait_selector(automation, selector, f"search node rename input {nid}")
    automation.eval(
        f"const i=document.querySelector({json.dumps(selector)});i.focus();"
        f"Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set.call(i,{json.dumps(name)});"
        f"i.dispatchEvent(new InputEvent('input',{{bubbles:true,inputType:'insertText',data:{json.dumps(name)}}}));"
        "i.dispatchEvent(new CompositionEvent('compositionstart',{bubbles:true}));"
        "i.dispatchEvent(new CompositionEvent('compositionend',{bubbles:true,data:"
        + json.dumps(name)
        + "}));"
        "i.dispatchEvent(new KeyboardEvent('keydown',{key:'Enter',code:'Enter',keyCode:13,bubbles:true,cancelable:true}));return true;"
    )
    wait_for(
        automation,
        f"const n=await window.mygo.call('Nodes.GetNode',{json.dumps(nid)});return n.name==={json.dumps(name)};",
        f"search node stored name {name}",
    )
    wait_for(
        automation,
        f"return document.querySelector('[data-testid=node-name-label-floating-{nid}]')?.textContent==={json.dumps(name)};",
        f"search node rendered name {name}",
    )


def verify_canvas_search(
    automation: Automation,
    env: dict[str, str],
    project: str,
    unmatched_node: str,
    ctx: SuiteContext | None = None,
) -> None:
    if exists(automation, "[data-testid=node-configuration-dock]"):
        close_config(automation)
    click(automation, "[data-testid=zoom-level]")
    wait_for(
        automation,
        "return Math.abs(Number(document.querySelector('[data-testid=\"workspace\"]').dataset.viewportZoom)-1)<0.01;",
        "zoom 100% for canvas search setup",
    )
    time.sleep(0.25)
    flush_pending(automation)

    # 先创建阅读顺序靠右的节点再创建靠左节点，首定位仍应由空间顺序选出左上命中
    right_node = add_node(automation, "image")
    _rename_node_for_search(automation, right_node, "Aurora Shot 2")
    left_node = add_node(automation, "image")
    _rename_node_for_search(automation, left_node, "Aurora Shot 1")
    mygo_call(
        automation,
        "Projects.UpdateNodePositions",
        project,
        [
            {"id": left_node, "x": 180, "y": 140, "z_index": 30},
            {"id": right_node, "x": 620, "y": 148, "z_index": 31},
        ],
    )
    flush_pending(automation)
    for nid, (pos_x, pos_y) in ((left_node, (180, 140)), (right_node, (620, 148))):
        wait_for(
            automation,
            f"const m=new DOMMatrixReadOnly(getComputedStyle(document.querySelector('[data-id=\"{nid}\"]')).transform);"
            f"return Math.abs(m.m41-{pos_x})<0.5&&Math.abs(m.m42-{pos_y})<0.5;",
            f"search node layout {nid}",
        )

    click(automation, "[data-testid=zoom-out]")
    wait_for(
        automation,
        "const z=Number(document.querySelector('[data-testid=\"workspace\"]').dataset.viewportZoom);return z>0.6&&z<0.99;",
        "non-default zoom for canvas search",
    )
    initial_viewport = wait_viewport_stable(automation, "search initial viewport")
    assert abs(initial_viewport[2] - 1.0) > 0.05, initial_viewport
    initial_scale = automation.eval(
        "const vp=document.querySelector('.react-flow__viewport');"
        "return new DOMMatrixReadOnly(getComputedStyle(vp).transform).a;"
    )
    assert abs(initial_scale - initial_viewport[2]) < 0.01, (initial_scale, initial_viewport)

    trigger = automation.eval(
        "const t=document.querySelector('[data-testid=canvas-search-trigger]'),c=document.querySelector('[data-testid=canvas-view-controls]');"
        "if(!t||!c)throw new Error('missing search trigger');"
        "const r=t.getBoundingClientRect(),cr=c.getBoundingClientRect();"
        "return {aria:t.getAttribute('aria-label')??'',width:r.width,height:r.height,"
        "inside:r.left>=cr.left&&r.right<=cr.right&&r.top>=cr.top&&r.bottom<=cr.bottom};"
    )
    assert trigger["aria"] and trigger["inside"], trigger
    assert abs(trigger["width"] - 30) < 1.5 and abs(trigger["height"] - 30) < 1.5, trigger

    with RemoteDesktopSession(env) as rd:
        for _ in range(3):
            if automation.eval("return document.hasFocus();"):
                break
            rd.press_tab()
            time.sleep(0.2)
        assert automation.eval("return document.hasFocus();"), "window did not gain keyboard focus"
        focused_canvas = automation.eval(
            "const canvas=document.querySelector('.ticket-canvas');canvas.focus();"
            "window.__searchKeyProbe=[];"
            "const probe=e=>{if(e.key.toLowerCase()==='f')"
            "window.__searchKeyProbe.push({key:e.key,ctrl:e.ctrlKey,trusted:e.isTrusted,prevented:e.defaultPrevented});};"
            "window.addEventListener('keydown',probe,true);"
            "window.__searchProbeOff=()=>window.removeEventListener('keydown',probe,true);"
            "return document.activeElement===canvas;"
        )
        assert focused_canvas, "canvas did not accept focus before Ctrl+F"
        rd.press_keycode(KEY_F, ctrl=True)
        wait_selector(automation, "[data-testid=canvas-search-bar]", "canvas search bar open", visible=True)
        wait_for(
            automation,
            "return document.activeElement===document.querySelector('[data-testid=canvas-search-input]');",
            "search input focused by Ctrl+F",
        )
        probe = automation.eval(
            "window.__searchProbeOff?.();const entries=window.__searchKeyProbe;"
            "delete window.__searchProbeOff;delete window.__searchKeyProbe;return entries;"
        )
        assert any(
            entry["key"].lower() == "f" and entry["ctrl"] and entry["trusted"] and entry["prevented"]
            for entry in probe
        ), probe

        layout = automation.eval(
            "const bar=document.querySelector('[data-testid=canvas-search-bar]'),br=bar.getBoundingClientRect(),"
            "hud=document.querySelector('.workspace-top-hud').getBoundingClientRect(),"
            "controls=document.querySelector('[data-testid=canvas-view-controls]').getBoundingClientRect(),"
            "workspace=document.querySelector('[data-testid=\"workspace\"]').getBoundingClientRect(),"
            "input=document.querySelector('[data-testid=canvas-search-input]'),ir=input.getBoundingClientRect();"
            "return {top:br.top,bottom:br.bottom,left:br.left,right:br.right,width:br.width,height:br.height,"
            "hudBottom:hud.bottom,controlsTop:controls.top,workspaceWidth:workspace.width,workspaceHeight:workspace.height,"
            "inputWidth:ir.width,inputType:input.type,placeholder:input.getAttribute('placeholder')??'',"
            "inputAria:input.getAttribute('aria-label')??'',barRole:bar.getAttribute('role'),barAria:bar.getAttribute('aria-label')??'',"
            "closeAria:document.querySelector('[data-testid=canvas-search-close]')?.getAttribute('aria-label')??''};"
        )
        assert layout["barRole"] == "search" and layout["barAria"], layout
        assert layout["inputType"] == "text" and layout["inputWidth"] > 150, layout
        assert layout["inputAria"] and layout["placeholder"] and layout["closeAria"], layout
        assert abs(layout["width"] - 320) < 1.5 and abs(layout["height"] - 36) < 1.5, layout
        assert layout["left"] >= 8 and layout["right"] <= layout["workspaceWidth"] - 17, layout
        assert abs((layout["workspaceWidth"] - layout["right"]) - 18) < 1.5, layout
        assert layout["top"] >= layout["hudBottom"] + 10, layout
        assert abs((layout["top"] - layout["hudBottom"]) - 12) < 1.5, layout
        assert layout["bottom"] < layout["controlsTop"] - 8, layout
        assert layout["bottom"] < layout["workspaceHeight"] - 8, layout
        opened_viewport = read_viewport(automation)
        assert all(abs(a - b) < 0.001 for a, b in zip(initial_viewport, opened_viewport)), (initial_viewport, opened_viewport)

        query_text = "aurora "
        automation.eval(
            "window.__searchInputProbe={samples:[],inputs:[],stop:false,done:false};"
            "const input=document.querySelector('[data-testid=canvas-search-input]');"
            "window.__searchInputListener=e=>{if(e.target===input)"
            "window.__searchInputProbe.inputs.push({value:input.value,trusted:e.isTrusted});};"
            "window.addEventListener('input',window.__searchInputListener,true);"
            "const tick=()=>{const ws=document.querySelector('[data-testid=\"workspace\"]'),vp=document.querySelector('.react-flow__viewport');"
            "if(ws&&vp){const m=new DOMMatrixReadOnly(getComputedStyle(vp).transform);"
            "window.__searchInputProbe.samples.push({scale:m.a,wsZoom:Number(ws.dataset.viewportZoom),tx:m.e,ty:m.f,"
            "active:document.activeElement?.getAttribute('data-testid')??'',value:input.value});}"
            "if(window.__searchInputProbe.stop){window.__searchInputProbe.done=true;return;}"
            "requestAnimationFrame(tick);};requestAnimationFrame(tick);return true;"
        )
        wait_for(
            automation,
            "return window.__searchInputProbe.samples.length>0;",
            "search input probe initial frame",
            interval=0.01,
        )
        query_keycodes = {" ": KEY_SPACE, "a": KEY_A, "o": KEY_O, "r": KEY_R, "u": KEY_U}
        rd.press_keycode(query_keycodes[query_text[0]])
        movement_deadline = time.monotonic() + 2.0
        while time.monotonic() < movement_deadline:
            if automation.eval(
                "const s=window.__searchInputProbe.samples;if(s.length===0)return false;"
                "const a=s[0],b=s[s.length-1];"
                "return Math.abs(b.tx-a.tx)+Math.abs(b.ty-a.ty)>0.5;"
            ):
                break
            time.sleep(0.005)
        else:
            raise AssertionError("viewport did not leave initial position after first search character")
        for char in query_text[1:]:
            rd.press_keycode(query_keycodes[char], hold_s=0.015)
        wait_for(
            automation,
            f"return document.querySelector('[data-testid=canvas-search-input]')?.value==={json.dumps(query_text)};",
            "trusted per-character search query",
        )
        wait_for(
            automation,
            "return document.querySelector('[data-testid=canvas-search-count]')?.textContent.trim()==='1 / 2';",
            "search match count 1 / 2",
        )
        wait_for(
            automation,
            f"const c=document.querySelector('.ticket-canvas').getBoundingClientRect(),"
            f"n=document.querySelector('[data-id=\"{left_node}\"]').getBoundingClientRect();"
            "return Math.abs((n.left+n.width/2)-(c.left+c.width/2))<2"
            "&&Math.abs((n.top+n.height/2)-(c.top+c.height/2))<2;",
            "first matching node centered in canvas",
        )
        final_viewport = wait_viewport_stable(automation, "search centered viewport")
        automation.eval("window.__searchInputProbe.stop=true;return true;")
        wait_for(
            automation,
            "return window.__searchInputProbe.done===true;",
            "search input probe finished",
        )
        input_probe = automation.eval(
            "window.removeEventListener('input',window.__searchInputListener,true);"
            "const p=window.__searchInputProbe;"
            "delete window.__searchInputProbe;delete window.__searchInputListener;"
            "return {samples:p.samples,inputs:p.inputs};"
        )
        samples = input_probe["samples"]
        typed_inputs = input_probe["inputs"]
        assert len(samples) >= 5, len(samples)
        assert all(sample["active"] == "canvas-search-input" for sample in samples), samples[:3]
        max_scale_drift = max(abs(sample["scale"] - initial_scale) for sample in samples)
        assert max_scale_drift < 0.0005, (max_scale_drift, initial_scale, [(s["scale"], s["value"]) for s in samples])
        max_zoom_drift = max(abs(sample["wsZoom"] - initial_viewport[2]) for sample in samples)
        assert max_zoom_drift < 0.0005, (max_zoom_drift, initial_viewport[2], [(s["wsZoom"], s["value"]) for s in samples])
        tx_span = max(sample["tx"] for sample in samples) - min(sample["tx"] for sample in samples)
        ty_span = max(sample["ty"] for sample in samples) - min(sample["ty"] for sample in samples)
        assert tx_span > 10 or ty_span > 10, (tx_span, ty_span)
        initial_tx, initial_ty = samples[0]["tx"], samples[0]["ty"]
        final_tx, final_ty = samples[-1]["tx"], samples[-1]["ty"]
        assert abs(samples[-1]["tx"] - samples[-2]["tx"]) < 0.01 and abs(samples[-1]["ty"] - samples[-2]["ty"]) < 0.01, samples[-2:]

        def _viewport_distance(sample: dict[str, Any], tx: float, ty: float) -> float:
            return abs(sample["tx"] - tx) + abs(sample["ty"] - ty)

        movement_start = next(
            (
                index
                for index, sample in enumerate(samples)
                if _viewport_distance(sample, initial_tx, initial_ty) > 0.5
            ),
            None,
        )
        assert movement_start is not None, (initial_tx, initial_ty, samples[:5])
        overlapping_char_changes = [
            (index, samples[index]["value"])
            for index in range(1, len(samples))
            if index > movement_start
            and samples[index]["value"] != samples[index - 1]["value"]
            and len(samples[index]["value"]) > len(query_text[0])
            and samples[index]["value"].startswith(query_text[0])
            and _viewport_distance(samples[index], initial_tx, initial_ty) > 0.5
            and _viewport_distance(samples[index], final_tx, final_ty) > 0.5
        ]
        assert overlapping_char_changes, (
            movement_start,
            (initial_tx, initial_ty),
            (final_tx, final_ty),
            [
                (index, sample["value"], sample["tx"], sample["ty"])
                for index, sample in enumerate(samples)
            ],
        )
        typed_values = [entry["value"] for entry in typed_inputs]
        assert len(typed_values) >= len(query_text), typed_values
        assert all(entry["trusted"] for entry in typed_inputs), typed_inputs
        assert typed_values[-len(query_text):] == [
            query_text[: index + 1] for index in range(len(query_text))
        ], typed_values

        centered = automation.eval(
            f"const c=document.querySelector('.ticket-canvas').getBoundingClientRect(),"
            f"n=document.querySelector('[data-id=\"{left_node}\"]').getBoundingClientRect();"
            "return {dx:(n.left+n.width/2)-(c.left+c.width/2),dy:(n.top+n.height/2)-(c.top+c.height/2),"
            "nodeWidth:n.width,nodeHeight:n.height};"
        )
        assert abs(centered["dx"]) < 2 and abs(centered["dy"]) < 2, centered
        assert abs(final_viewport[2] - initial_viewport[2]) < 0.001, (initial_viewport, final_viewport)
        assert abs(final_viewport[0] - initial_viewport[0]) + abs(final_viewport[1] - initial_viewport[1]) > 10, (
            initial_viewport,
            final_viewport,
        )
        final_scale = automation.eval(
            "const vp=document.querySelector('.react-flow__viewport');"
            "return new DOMMatrixReadOnly(getComputedStyle(vp).transform).a;"
        )
        assert abs(final_scale - initial_scale) < 0.0005, (initial_scale, final_scale)

        styles = automation.eval(
            f"const ids={json.dumps([left_node, right_node, unmatched_node])};"
            "const read=id=>{const node=document.querySelector('[data-id=\"'+id+'\"]');"
            "if(!node)throw new Error('missing search style node '+id);"
            "const card=node.querySelector('.node-main-card'),s=getComputedStyle(card);"
            "const marks=[...node.querySelectorAll('.node-name-search-mark')];"
            "return {match:node.querySelector('.canvas-node').dataset.searchMatch??null,"
            "outlineColor:s.outlineColor,outlineWidth:s.outlineWidth,outlineStyle:s.outlineStyle,outlineOffset:s.outlineOffset,"
            "opacity:Number(s.opacity),markTexts:marks.map(m=>m.textContent),"
            "markCurrent:marks.map(m=>m.dataset.searchCurrent??null)};};"
            "const canvas=document.querySelector('.ticket-canvas');"
            "return {nodes:Object.fromEntries(ids.map(id=>[id,read(id)])),"
            "searchActive:canvas.dataset.searchActive??null,"
            "selected:[...document.querySelectorAll('.react-flow__node.selected')].map(n=>n.dataset.id),"
            "activeTestId:document.activeElement?.getAttribute('data-testid')??'',"
            "configDock:!!document.querySelector('[data-testid=node-configuration-dock]'),"
            "markCount:document.querySelectorAll('.node-name-search-mark').length,"
            "count:document.querySelector('[data-testid=canvas-search-count]')?.textContent.trim()??'',"
            "status:document.querySelector('[data-testid=canvas-search-status]')?.textContent.trim()??'',"
            "inputValue:document.querySelector('[data-testid=canvas-search-input]')?.value??''};"
        )
        left_style = styles["nodes"][left_node]
        right_style = styles["nodes"][right_node]
        unmatched_style = styles["nodes"][unmatched_node]
        assert styles["searchActive"] == "true", styles
        assert styles["selected"] == [left_node] and not styles["configDock"], styles
        assert styles["activeTestId"] == "canvas-search-input", styles
        assert styles["count"] == "1 / 2" and "1" in styles["status"] and "2" in styles["status"], styles
        assert styles["inputValue"] == query_text and styles["markCount"] == 2, styles
        assert left_style["match"] == "current" and right_style["match"] == "match", styles
        assert unmatched_style["match"] is None, styles
        _assert_search_outline(left_style, "current search match", width="2px", offset="2px", alpha=1.0)
        _assert_search_outline(right_style, "secondary search match", width="1px", offset="1px", alpha=0.44)
        assert left_style["markTexts"] == ["Aurora"] and left_style["markCurrent"] == ["true"], left_style
        assert right_style["markTexts"] == ["Aurora"] and right_style["markCurrent"] == [None], right_style
        assert abs(unmatched_style["opacity"] - 0.62) < 0.02, unmatched_style

        # 多结果连续快速 Enter / Shift+Enter 循环：逐帧采样验证动画期间与多次跳转后缩放恒定、焦点保持在输入框
        automation.eval(
            "window.__jumpProbe=[];window.__jumpProbeStop=false;window.__jumpProbeDone=false;"
            "const tick=()=>{const ws=document.querySelector('[data-testid=\"workspace\"]'),"
            "vp=document.querySelector('.react-flow__viewport');"
            "if(ws&&vp){const m=new DOMMatrixReadOnly(getComputedStyle(vp).transform);"
            "window.__jumpProbe.push({scale:m.a,wsZoom:Number(ws.dataset.viewportZoom),tx:m.e,ty:m.f,"
            "active:document.activeElement?.getAttribute('data-testid')??'',"
            "count:document.querySelector('[data-testid=canvas-search-count]')?.textContent.trim()??''});}"
            "if(window.__jumpProbeStop){window.__jumpProbeDone=true;return;}"
            "requestAnimationFrame(tick);};requestAnimationFrame(tick);return true;"
        )
        for _ in range(3):
            rd.press_keycode(KEY_ENTER)
        wait_for(
            automation,
            "return document.querySelector('[data-testid=canvas-search-count]')?.textContent.trim()==='2 / 2';",
            "rapid Enter burst lands on second match",
        )
        wait_for(
            automation,
            f"const c=document.querySelector('.ticket-canvas').getBoundingClientRect(),"
            f"n=document.querySelector('[data-id=\"{right_node}\"]').getBoundingClientRect();"
            "return Math.abs((n.left+n.right)/2-(c.left+c.right)/2)<2"
            "&&Math.abs((n.top+n.bottom)/2-(c.top+c.bottom)/2)<2;",
            "second match centered after rapid Enter burst",
        )
        for _ in range(3):
            rd.press_keycode(KEY_ENTER, shift=True)
        wait_for(
            automation,
            "return document.querySelector('[data-testid=canvas-search-count]')?.textContent.trim()==='1 / 2';",
            "rapid Shift+Enter burst wraps back to first match",
        )
        wait_for(
            automation,
            f"const c=document.querySelector('.ticket-canvas').getBoundingClientRect(),"
            f"n=document.querySelector('[data-id=\"{left_node}\"]').getBoundingClientRect();"
            "return Math.abs((n.left+n.right)/2-(c.left+c.right)/2)<2"
            "&&Math.abs((n.top+n.bottom)/2-(c.top+c.bottom)/2)<2;",
            "first match centered after rapid Shift+Enter burst",
        )
        automation.eval("window.__jumpProbeStop=true;return true;")
        wait_for(automation, "return window.__jumpProbeDone===true;", "jump probe finished")
        jump_samples = automation.eval(
            "const out=window.__jumpProbe??[];"
            "delete window.__jumpProbe;delete window.__jumpProbeStop;delete window.__jumpProbeDone;return out;"
        )
        assert len(jump_samples) >= 8, len(jump_samples)
        assert all(sample["active"] == "canvas-search-input" for sample in jump_samples), jump_samples[:5]
        jump_scale_drift = max(abs(sample["scale"] - initial_scale) for sample in jump_samples)
        assert jump_scale_drift < 0.0005, (jump_scale_drift, initial_scale)
        jump_zoom_drift = max(abs(sample["wsZoom"] - initial_viewport[2]) for sample in jump_samples)
        assert jump_zoom_drift < 0.0005, (jump_zoom_drift, initial_viewport[2])
        jump_tx_span = max(sample["tx"] for sample in jump_samples) - min(sample["tx"] for sample in jump_samples)
        jump_ty_span = max(sample["ty"] for sample in jump_samples) - min(sample["ty"] for sample in jump_samples)
        assert jump_tx_span > 10 or jump_ty_span > 10, (jump_tx_span, jump_ty_span)
        observed_counts = {sample["count"] for sample in jump_samples}
        assert "1 / 2" in observed_counts and "2 / 2" in observed_counts, observed_counts
        distinct_tx = len({round(sample["tx"], 2) for sample in jump_samples})
        assert distinct_tx > 3, distinct_tx
        after_jump = automation.eval(
            "const input=document.querySelector('[data-testid=canvas-search-input]'),"
            "prev=document.querySelector('[data-testid=canvas-search-prev]'),"
            "next=document.querySelector('[data-testid=canvas-search-next]');"
            "return {active:document.activeElement===input,"
            "selected:[...document.querySelectorAll('.react-flow__node.selected')].map(n=>n.dataset.id),"
            "count:document.querySelector('[data-testid=canvas-search-count]')?.textContent.trim()??'',"
            "prevDisabled:prev?.disabled??null,nextDisabled:next?.disabled??null,"
            "prevAria:prev?.getAttribute('aria-label')??'',nextAria:next?.getAttribute('aria-label')??'',"
            f"leftMatch:document.querySelector('[data-id=\"{left_node}\"] .canvas-node')?.dataset.searchMatch??null,"
            f"rightMatch:document.querySelector('[data-id=\"{right_node}\"] .canvas-node')?.dataset.searchMatch??null,"
            "configDock:!!document.querySelector('[data-testid=node-configuration-dock]')};"
        )
        assert after_jump["active"], after_jump
        assert after_jump["selected"] == [left_node], after_jump
        assert after_jump["count"] == "1 / 2", after_jump
        assert after_jump["prevDisabled"] is False and after_jump["nextDisabled"] is False, after_jump
        assert after_jump["prevAria"] and after_jump["nextAria"], after_jump
        assert after_jump["leftMatch"] == "current" and after_jump["rightMatch"] == "match", after_jump
        assert not after_jump["configDock"], after_jump
        after_jump_viewport = wait_viewport_stable(automation, "viewport stable after rapid match cycling")
        assert abs(after_jump_viewport[2] - initial_viewport[2]) < 0.001, (initial_viewport, after_jump_viewport)
        after_jump_scale = automation.eval(
            "const vp=document.querySelector('.react-flow__viewport');"
            "return new DOMMatrixReadOnly(getComputedStyle(vp).transform).a;"
        )
        assert abs(after_jump_scale - initial_scale) < 0.0005, (initial_scale, after_jump_scale)

        before_escape = wait_viewport_stable(automation, "search before escape viewport")
        rd.press_keycode(KEY_ESC)
        wait_selector(automation, "[data-testid=canvas-search-bar]", "search bar closed by Escape", absent=True)
        wait_for(
            automation,
            f"return document.activeElement?.matches('[data-id=\"{left_node}\"] [data-canvas-main-card]');",
            "Escape focus handoff to located node card",
        )
        time.sleep(0.3)
        after_escape = read_viewport(automation)
        assert all(abs(a - b) < 0.001 for a, b in zip(before_escape, after_escape)), (before_escape, after_escape)
        cleared = automation.eval(
            "const canvas=document.querySelector('.ticket-canvas');"
            f"const card=document.querySelector('[data-id=\"{left_node}\"] .node-main-card'),s=getComputedStyle(card);"
            f"const other=document.querySelector('[data-id=\"{unmatched_node}\"] .node-main-card');"
            "return {searchActive:canvas.dataset.searchActive??null,"
            "matchCount:document.querySelectorAll('[data-search-match]').length,"
            "markCount:document.querySelectorAll('.node-name-search-mark').length,"
            "outlineColor:s.outlineColor,outlineWidth:s.outlineWidth,outlineOffset:s.outlineOffset,outlineStyle:s.outlineStyle,"
            "unmatchedOpacity:other?Number(getComputedStyle(other).opacity):null,"
            "selected:[...document.querySelectorAll('.react-flow__node.selected')].map(n=>n.dataset.id),"
            "configDock:!!document.querySelector('[data-testid=node-configuration-dock]')};"
        )
        assert cleared["searchActive"] is None and cleared["matchCount"] == 0 and cleared["markCount"] == 0, cleared
        assert cleared["selected"] == [left_node] and not cleared["configDock"], cleared
        assert cleared["unmatchedOpacity"] is not None and abs(cleared["unmatchedOpacity"] - 1.0) < 0.02, cleared
        _assert_search_outline(cleared, "focus handoff ring", width="2px", offset="2px", alpha=0.56)
    if ctx is not None:
        _verify_canvas_search_short_viewport(ctx)


def _rect_intersects(first: dict[str, float], second: dict[str, float]) -> bool:
    return (
        min(first["right"], second["right"]) - max(first["left"], second["left"]) > 0.5
        and min(first["bottom"], second["bottom"]) - max(first["top"], second["top"]) > 0.5
    )


def _run_canvas_search_short_viewport_flow(automation: Automation) -> None:
    project = create_project(automation, "Short Search")
    node_a = add_node(automation, "image")
    _rename_node_for_search(automation, node_a, "短视口-镜头1")
    node_b = add_node(automation, "image")
    _rename_node_for_search(automation, node_b, "短视口-镜头2")
    mygo_call(
        automation,
        "Projects.UpdateNodePositions",
        project,
        [
            {"id": node_a, "x": 120, "y": 140, "z_index": 10},
            {"id": node_b, "x": 520, "y": 140, "z_index": 11},
        ],
    )
    flush_pending(automation)
    for nid, (px, py) in ((node_a, (120, 140)), (node_b, (520, 140))):
        wait_for(
            automation,
            f"const m=new DOMMatrixReadOnly(getComputedStyle(document.querySelector('[data-id=\"{nid}\"]')).transform);"
            f"return Math.abs(m.m41-{px})<0.5&&Math.abs(m.m42-{py})<0.5;",
            f"short viewport node layout {nid}",
        )
    click(automation, "[data-testid=zoom-level]")
    wait_for(
        automation,
        "return Math.abs(Number(document.querySelector('[data-testid=\"workspace\"]').dataset.viewportZoom)-1)<0.01;",
        "short viewport zoom 100%",
    )
    time.sleep(0.25)

    pre_open = automation.eval(
        "const hit=sel=>{const el=document.querySelector(sel);if(!el)return false;"
        "const r=el.getBoundingClientRect(),h=document.elementFromPoint(r.left+r.width/2,r.top+r.height/2);"
        "return Boolean(h&&(h===el||el.contains(h)));};"
        "return {trigger:hit('[data-testid=canvas-search-trigger]'),"
        "settings:hit('[data-testid=workspace-settings-button]'),zoomFit:hit('[data-testid=zoom-fit]'),"
        "back:hit('[data-testid=back-to-projects]'),projectName:hit('[data-testid=project-name]'),"
        "taskTrigger:hit('[data-testid=task-list-trigger]'),toolbarAdd:hit('[data-testid=toolbar-add]'),"
        "toolbarLibrary:hit('[data-testid=toolbar-library]'),toolbarImport:hit('[data-testid=toolbar-import]')};"
    )
    assert all(pre_open.values()), pre_open
    real_click(automation, "[data-testid=canvas-search-trigger]")
    wait_selector(automation, "[data-testid=canvas-search-bar]", "short viewport search open", visible=True)
    wait_for(
        automation,
        "return document.activeElement?.getAttribute('data-testid')==='canvas-search-input';",
        "short viewport search input focus",
    )
    set_input(automation, "canvas-search-input", "短视口")
    wait_for(
        automation,
        "return document.querySelector('[data-testid=canvas-search-count]')?.textContent.trim()==='1 / 2';",
        "short viewport search count",
    )
    wait_for(
        automation,
        f"const c=document.querySelector('.ticket-canvas').getBoundingClientRect(),"
        f"n=document.querySelector('[data-id=\"{node_a}\"]').getBoundingClientRect();"
        "return Math.abs((n.left+n.right)/2-(c.left+c.right)/2)<2"
        "&&Math.abs((n.top+n.bottom)/2-(c.top+c.bottom)/2)<2;",
        "short viewport first match centered",
    )
    layout = automation.eval(
        "const rect=sel=>{const el=document.querySelector(sel);if(!el)return null;const r=el.getBoundingClientRect();"
        "return {left:r.left,top:r.top,right:r.right,bottom:r.bottom,width:r.width,height:r.height};};"
        "const hit=sel=>{const el=document.querySelector(sel);if(!el)return null;const r=el.getBoundingClientRect();"
        "const h=document.elementFromPoint(r.left+r.width/2,r.top+r.height/2);return Boolean(h&&(h===el||el.contains(h)));};"
        "return {width:innerWidth,height:innerHeight,docScrollWidth:document.documentElement.scrollWidth,"
        "bodyScrollWidth:document.body.scrollWidth,"
        "canvas:rect('.ticket-canvas'),bar:rect('[data-testid=canvas-search-bar]'),"
        "input:rect('[data-testid=canvas-search-input]'),prev:rect('[data-testid=canvas-search-prev]'),"
        "next:rect('[data-testid=canvas-search-next]'),close:rect('[data-testid=canvas-search-close]'),"
        "hud:rect('.workspace-top-hud'),projectHud:rect('[data-testid=project-hud]'),"
        "taskTrigger:rect('[data-testid=task-list-trigger]'),toolbar:rect('[data-testid=canvas-toolbar]'),"
        "controls:rect('[data-testid=canvas-view-controls]'),"
        "settings:rect('[data-testid=workspace-settings-button]'),"
        "hit:{input:hit('[data-testid=canvas-search-input]'),prev:hit('[data-testid=canvas-search-prev]'),"
        "next:hit('[data-testid=canvas-search-next]'),close:hit('[data-testid=canvas-search-close]'),"
        "trigger:hit('[data-testid=canvas-search-trigger]'),zoomFit:hit('[data-testid=zoom-fit]'),"
        "toolSelect:hit('[data-testid=canvas-tool-select]'),settings:hit('[data-testid=workspace-settings-button]'),"
        "projectName:hit('[data-testid=project-name]'),back:hit('[data-testid=back-to-projects]'),"
        "taskTrigger:hit('[data-testid=task-list-trigger]'),toolbarAdd:hit('[data-testid=toolbar-add]'),"
        "toolbarLibrary:hit('[data-testid=toolbar-library]'),toolbarImport:hit('[data-testid=toolbar-import]')},"
        "prevDisabled:document.querySelector('[data-testid=canvas-search-prev]')?.disabled??null,"
        "nextDisabled:document.querySelector('[data-testid=canvas-search-next]')?.disabled??null,"
        "inputValue:document.querySelector('[data-testid=canvas-search-input]')?.value??''};"
    )
    assert layout["width"] == 860 and layout["height"] == 560, layout
    assert layout["docScrollWidth"] <= layout["width"] + 1 and layout["bodyScrollWidth"] <= layout["width"] + 1, layout
    for key in ("canvas", "bar", "input", "prev", "next", "close", "hud", "projectHud", "taskTrigger", "toolbar", "controls", "settings"):
        assert layout[key] is not None, (key, layout)
    bar, canvas, hud = layout["bar"], layout["canvas"], layout["hud"]
    assert abs(bar["width"] - 320) < 1.5 and abs(bar["height"] - 36) < 1.5, bar
    assert bar["left"] >= canvas["left"] - 0.5 and bar["right"] <= canvas["right"] + 0.5, bar
    assert bar["top"] >= canvas["top"] and bar["bottom"] <= canvas["bottom"], bar
    assert abs((layout["width"] - bar["right"]) - 18) < 2, bar
    assert abs((bar["top"] - hud["bottom"]) - 12) < 2, (bar, hud)
    for key in ("hud", "projectHud", "taskTrigger", "toolbar", "controls", "settings"):
        assert not _rect_intersects(bar, layout[key]), (key, bar, layout[key])
    assert not _rect_intersects(layout["controls"], layout["settings"]), (layout["controls"], layout["settings"])
    assert not _rect_intersects(layout["toolbar"], layout["controls"]), (layout["toolbar"], layout["controls"])
    assert not _rect_intersects(layout["toolbar"], layout["settings"]), (layout["toolbar"], layout["settings"])
    assert not _rect_intersects(layout["projectHud"], layout["taskTrigger"]), (layout["projectHud"], layout["taskTrigger"])
    assert layout["controls"]["bottom"] <= layout["height"] - 8, layout["controls"]
    assert layout["settings"]["bottom"] <= layout["height"] - 8, layout["settings"]
    assert bar["bottom"] <= layout["controls"]["top"] - 8, (bar, layout["controls"])
    assert layout["input"]["width"] > 100, layout["input"]
    assert layout["prevDisabled"] is False and layout["nextDisabled"] is False, layout
    assert layout["inputValue"] == "短视口", layout
    assert all(layout["hit"].values()), layout["hit"]

    real_click(automation, f'[data-id="{node_a}"] .node-main-card')
    wait_selector(automation, "[data-testid=node-configuration-dock]", "short viewport dock", visible=True)
    wait_for(
        automation,
        f"return document.querySelector('[data-testid=node-configuration-dock]')?.dataset.nodeId==='{node_a}';",
        "short viewport dock node",
    )
    time.sleep(0.35)
    overlay = automation.eval(
        "const rect=sel=>{const el=document.querySelector(sel);if(!el)return null;const r=el.getBoundingClientRect();"
        "return {left:r.left,top:r.top,right:r.right,bottom:r.bottom,width:r.width,height:r.height};};"
        "const hit=sel=>{const el=document.querySelector(sel);if(!el)return null;const r=el.getBoundingClientRect();"
        "const h=document.elementFromPoint(r.left+r.width/2,r.top+r.height/2);return Boolean(h&&(h===el||el.contains(h)));};"
        "return {bar:rect('[data-testid=canvas-search-bar]'),dock:rect('[data-testid=node-configuration-dock]'),"
        "controls:rect('[data-testid=canvas-view-controls]'),settings:rect('[data-testid=workspace-settings-button]'),"
        "hitDockFooter:hit('[data-testid=configuration-footer]'),"
        "hitModelTrigger:hit('[data-testid=configuration-model-trigger]'),"
        "hitClose:hit('[data-testid=canvas-search-close]'),hitNext:hit('[data-testid=canvas-search-next]'),"
        "barOpen:!!document.querySelector('[data-testid=canvas-search-bar]'),"
        "count:document.querySelector('[data-testid=canvas-search-count]')?.textContent.trim()??''};"
    )
    assert overlay["barOpen"] and overlay["count"] == "1 / 2", overlay
    assert overlay["dock"] is not None and overlay["controls"] is not None and overlay["settings"] is not None, overlay
    # 生成面板按设计层级位于搜索栏之下；两者同时打开时均保持可点击且不遮挡底部控制栏与设置按钮
    assert not _rect_intersects(overlay["dock"], overlay["controls"]), overlay
    assert not _rect_intersects(overlay["dock"], overlay["settings"]), overlay
    assert overlay["dock"]["bottom"] <= overlay["controls"]["top"] - 8, overlay
    assert overlay["hitDockFooter"] and overlay["hitModelTrigger"], overlay
    assert overlay["hitClose"] and overlay["hitNext"], overlay

    real_click(automation, "[data-testid=canvas-search-next]")
    wait_for(
        automation,
        "return document.querySelector('[data-testid=canvas-search-count]')?.textContent.trim()==='2 / 2';",
        "short viewport next button count",
    )
    wait_for(
        automation,
        "return document.activeElement?.getAttribute('data-testid')==='canvas-search-input';",
        "short viewport next keeps input focus",
    )
    wait_for(
        automation,
        "return !document.querySelector('[data-testid=node-configuration-dock]');",
        "short viewport step closes other dock",
    )
    wait_for(
        automation,
        f"const c=document.querySelector('.ticket-canvas').getBoundingClientRect(),"
        f"n=document.querySelector('[data-id=\"{node_b}\"]').getBoundingClientRect();"
        "return Math.abs((n.left+n.right)/2-(c.left+c.right)/2)<2"
        "&&Math.abs((n.top+n.bottom)/2-(c.top+c.bottom)/2)<2;",
        "short viewport second match centered",
    )
    real_click(automation, "[data-testid=canvas-search-prev]")
    wait_for(
        automation,
        "return document.querySelector('[data-testid=canvas-search-count]')?.textContent.trim()==='1 / 2';",
        "short viewport prev button count",
    )
    wait_for(
        automation,
        "return document.activeElement?.getAttribute('data-testid')==='canvas-search-input';",
        "short viewport prev keeps input focus",
    )
    wait_for(
        automation,
        f"const c=document.querySelector('.ticket-canvas').getBoundingClientRect(),"
        f"n=document.querySelector('[data-id=\"{node_a}\"]').getBoundingClientRect();"
        "return Math.abs((n.left+n.right)/2-(c.left+c.right)/2)<2"
        "&&Math.abs((n.top+n.bottom)/2-(c.top+c.bottom)/2)<2;",
        "short viewport first match recentered",
    )
    real_click(automation, "[data-testid=canvas-search-close]")
    wait_selector(automation, "[data-testid=canvas-search-bar]", "short viewport search closed", absent=True)
    wait_for(
        automation,
        f"return document.activeElement?.matches('[data-id=\"{node_a}\"] [data-canvas-main-card]');",
        "short viewport close hands off focus to located card",
    )
    closed = automation.eval(
        "return {docScrollWidth:document.documentElement.scrollWidth,bodyScrollWidth:document.body.scrollWidth,"
        "bar:!!document.querySelector('[data-testid=canvas-search-bar]')};"
    )
    assert not closed["bar"] and closed["docScrollWidth"] <= 861 and closed["bodyScrollWidth"] <= 861, closed
    flush_pending(automation)
    automation.menu("文件", "退出 Kurobako")


def _verify_canvas_search_short_viewport(ctx: SuiteContext) -> None:
    with ctx.make_temp_dir(prefix="kb-short-search-") as temp:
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
                temp_path / "short-search.log",
                lambda automation, _w, _p: _run_canvas_search_short_viewport_flow(automation),
            )
