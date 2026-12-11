"""域 8：系统减弱动态效果即时卸载、Mutter 可信 Tab 双层焦点环像素契约与 HiDPI 90Hz 拖拽门禁"""

from __future__ import annotations

import ctypes
import json
import math
import os
from pathlib import Path
import re
import shutil
import statistics
import subprocess
import time
from typing import Any

from e2e import dom, harness
from e2e.fake_provider import FakeProviderServer
from e2e.media_fixtures import make_mp4, write_png
from e2e.remote_desktop import (
    BTN_LEFT,
    KEY_A,
    KEY_ESC,
    KEY_F10,
    RemoteDesktopSession,
    clear_pointer_log,
    configure_reduced_motion,
    install_focus_probe,
    read_pointer_log,
    sample_stage_edge,
    tab_roundtrip,
)


def _ensure_minimax(automation: harness.Automation) -> str:
    for provider in dom.mygo_call(automation, "Generation.ListProviders"):
        if provider["track"] == "media" and provider["preset_id"] == "minimax":
            return str(provider["id"])
    dom.open_provider_manager(automation)
    dom.click(automation, "[data-testid=provider-new-button]")
    dom.set_input(automation, "provider-name-input", "MiniMax 验收账号")
    dom.click(automation, "[data-testid=provider-save-button]")
    harness.wait_for(
        automation,
        "return (await window.mygo.call('Generation.ListProviders')).some(v=>v.track==='media'&&v.preset_id==='minimax');",
        "MiniMax provider save",
    )
    provider_id = next(
        str(p["id"])
        for p in dom.mygo_call(automation, "Generation.ListProviders")
        if p["track"] == "media" and p["preset_id"] == "minimax"
    )
    dom.close_provider_manager(automation)
    return provider_id


def _generate_version(automation: harness.Automation, node_id: str, expected_count: int, label: str) -> list[dict[str, Any]]:
    dom.click(automation, "[aria-label=生成]")

    def _ready() -> list[dict[str, Any]] | None:
        node = dom.get_node(automation, node_id)
        versions = dom.mygo_call(automation, "Nodes.ListNodeVersions", node_id)
        if node["version_count"] == expected_count and len(versions) == expected_count and node["current_asset_id"] and node["selected_version_id"] == versions[-1]["id"]:
            return versions
        return None

    versions = harness.wait_until(_ready, label, timeout=40.0)
    dom.wait_node_lock(automation, node_id, locked=False)
    return versions


def _open_viewer_card(automation: harness.Automation, node_id: str) -> None:
    sel = f'[data-id="{node_id}"] .node-main-card'
    info = automation.eval(
        f"const el=document.querySelector({json.dumps(sel)});if(!el)throw new Error('missing '+{json.dumps(sel)});"
        "const r=el.getBoundingClientRect(),x=r.left+r.width*0.82,y=r.top+r.height*0.18,hit=document.elementFromPoint(x,y);"
        "const nodes=[...document.querySelectorAll('.react-flow__node')].map(n=>({id:n.dataset.id,rect:n.getBoundingClientRect()}));"
        "const zoom=document.querySelector('[data-testid=workspace]')?.dataset.viewportZoom;"
        f"return {{rect:r,x,y,hitTag:hit?.tagName,hitNode:hit?.closest('.react-flow__node')?.dataset?.id,zoom,nodes,ok:Boolean(hit&&hit.closest({json.dumps(sel)}))}};"
    )
    assert info["ok"], (node_id, info)
    dom.double_click(automation, sel, point=(info["x"], info["y"]))
    dom.wait_selector(automation, "[aria-label=媒体查看器]", "media viewer")


def _computed_style(automation: harness.Automation, selector: str, pseudo: str | None = None) -> dict[str, Any]:
    pseudo_arg = json.dumps(pseudo) if pseudo else "null"
    return automation.eval(
        f"const t=document.querySelector({json.dumps(selector)});if(!t)throw new Error('missing style target '+{json.dumps(selector)});"
        f"const s=getComputedStyle(t,{pseudo_arg});"
        "return {outlineColor:s.outlineColor,outlineWidth:s.outlineWidth,outlineStyle:s.outlineStyle,"
        "outlineOffset:s.outlineOffset,boxShadow:s.boxShadow,opacity:s.opacity,color:s.color};"
    )


def _alpha_of(value: str) -> float | None:
    m = re.search(r"rgba?\(([^)]+)\)", value)
    if not m:
        return None
    parts = [p.strip() for p in m.group(1).split(",")]
    return 1.0 if len(parts) < 4 else float(parts[3])


def _assert_ring(style: dict[str, Any], label: str, *, inset: bool = False, alpha: float = 0.92, allow_inset_rim: bool = False) -> None:
    assert style["outlineStyle"] == "solid", (label, style)
    assert style["outlineWidth"] == "2px", (label, style)
    assert "244, 246, 250" in style["outlineColor"], (label, style)
    ring_alpha = _alpha_of(style["outlineColor"])
    assert ring_alpha is not None and abs(ring_alpha - alpha) < 0.02, (label, style)
    assert "8, 9, 12" in style["boxShadow"], (label, style)
    if inset:
        assert "inset" in style["boxShadow"], (label, style)
        assert style["outlineOffset"] == "-4px", (label, style)
    else:
        if not allow_inset_rim:
            assert "inset" not in style["boxShadow"], (label, style)
        assert style["outlineOffset"] == "2px", (label, style)


def _assert_global_ring(style: dict[str, Any], label: str) -> None:
    assert style["outlineStyle"] == "solid", (label, style)
    assert style["outlineWidth"] == "2px", (label, style)
    assert "244, 246, 250" in style["outlineColor"], (label, style)
    ring_alpha = _alpha_of(style["outlineColor"])
    assert ring_alpha is not None and abs(ring_alpha - 0.56) < 0.02, (label, style)
    assert style["boxShadow"] == "none", (label, style)


def _assert_reduced_motion(automation: harness.Automation, label: str) -> None:
    harness.wait_for(automation, "return matchMedia('(prefers-reduced-motion: reduce)').matches===true;", label)


def _verify_reduced_motion_and_home_tab(automation: harness.Automation, rd: RemoteDesktopSession) -> tuple[str, str]:
    project_id = dom.create_project(automation, f"E2E 减弱动态 {time.strftime('%H%M%S')}")
    _assert_reduced_motion(automation, "reduced motion preference before editing")

    node_id = dom.add_node(automation, "text")
    frames = automation.eval(
        f"const n=document.querySelector('[data-id=\"{node_id}\"]'),b=n.getBoundingClientRect();"
        "n.dispatchEvent(new MouseEvent('dblclick',{bubbles:true,cancelable:true,view:window,detail:2,clientX:b.left+24,clientY:b.top+24}));"
        "const transforms=[];let s=null;const dl=performance.now()+1000;"
        "while(!(s=document.querySelector('.text-editor-window'))&&performance.now()<dl){await new Promise(requestAnimationFrame);}"
        "if(!s)return {mounted:false,transforms};"
        "for(let i=0;i<3;i+=1){transforms.push(getComputedStyle(s).transform);await new Promise(requestAnimationFrame);s=document.querySelector('.text-editor-window');if(!s)break;}"
        "return {mounted:true,transforms};"
    )
    dom.wait_selector(automation, ".text-editor-window .tiptap", "Tiptap editor")
    assert frames["mounted"] and frames["transforms"], frames
    assert all(t in ("none", "matrix(1, 0, 0, 1, 0, 0)") for t in frames["transforms"]), frames

    btn_style = automation.eval(
        "const b=document.querySelector('[data-testid=close-text-editor]');if(!b)throw new Error('missing done button');"
        "const s=getComputedStyle(b);"
        "return {borderStyle:s.borderTopStyle,borderWidth:s.borderTopWidth,backgroundColor:s.backgroundColor,"
        "color:s.color,fontSize:s.fontSize,fontWeight:s.fontWeight,height:s.height,borderRadius:s.borderRadius};"
    )
    assert btn_style == {
        "borderStyle": "solid",
        "borderWidth": "1px",
        "backgroundColor": "rgba(255, 255, 255, 0.06)",
        "color": "rgb(244, 246, 250)",
        "fontSize": "11px",
        "fontWeight": "700",
        "height": "28px",
        "borderRadius": "999px",
    }, btn_style

    dom.type_in_editor(automation, "减弱动态效果正文")
    timing = automation.eval(
        "const start=performance.now();document.querySelector('[data-testid=close-text-editor]').click();"
        "let removed=false;while(performance.now()-start<300){await new Promise(requestAnimationFrame);"
        "if(!document.querySelector('.text-editor-window')){removed=true;break;}}"
        "const elapsed=performance.now()-start;await window.kurobakoFlushPending();"
        "return {removed,elapsed,inert:document.getElementById('root').inert};"
    )
    assert timing["removed"] and timing["elapsed"] < 320, timing
    harness.wait_for(
        automation,
        "return !document.querySelector('.text-editor-window') && document.getElementById('root').inert===false;",
        "focus released after reduced-motion close",
    )
    assert dom.get_node(automation, node_id)["text_body"] == "减弱动态效果正文"

    dom.open_text_editor(automation, node_id)
    assert "减弱动态效果正文" in automation.eval("return document.querySelector('.text-editor-window .tiptap')?.innerText??'';")
    dom.close_text_editor(automation)

    dom.back_to_projects(automation)
    dom.wait_selector(automation, "[data-testid=project-search-input]", "project home")
    if not automation.eval("return document.hasFocus();"):
        rd.press_tab()
        time.sleep(0.2)
    automation.eval(
        f"document.querySelector('[data-testid=open-project-{project_id}]').focus();"
        "if(Array.isArray(window.__focusProbeLog))window.__focusProbeLog.length=0;return true;"
    )
    rename_id = f"rename-project-{project_id}"
    for _ in range(3):
        rd.press_tab()
        time.sleep(0.2)
        if automation.eval("return document.activeElement?.getAttribute('data-testid');") == rename_id:
            break
    else:
        raise AssertionError("trusted Tab did not reach the card rename control")
    probe_log = automation.eval("return {hasFocus:document.hasFocus(),active:document.activeElement?.getAttribute('data-testid'),log:window.__focusProbeLog??null};")
    tab_events = [
        e for e in (probe_log["log"] or []) if e["type"] == "keydown" and e.get("code") == "Tab"
    ]
    assert tab_events and all(e["trusted"] for e in tab_events), probe_log

    # 指针交互后 Shift+F10 不受 WebKitGTK :focus-visible 启发式影响，必须进入键盘模态并显示焦点环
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
    card_style = _computed_style(automation, f"[data-testid=open-project-{project_id}]")
    _assert_ring(card_style, "project card focus ring", inset=True)
    return project_id, node_id


def _verify_provider_dirty_modality(automation: harness.Automation, rd: RemoteDesktopSession, shot_dir: Path) -> None:
    """覆盖鼠标打开的未保存确认：打字不切换模态、指针态无焦点环、可信 Tab 显示焦点环"""
    rd.click_selector(automation, "[data-testid=hud-providers-button]")
    dom.wait_selector(automation, "[data-testid=provider-manager-dialog]", "provider manager by pointer", visible=True)
    rd.click_selector(automation, "[data-testid=provider-name-input]")
    rd.press_keycode(KEY_A)
    rd.press_keycode(KEY_A)
    typed = automation.eval(
        "return {value:document.querySelector('[data-testid=provider-name-input]')?.value??'',"
        "modality:document.documentElement.dataset.focusModality};"
    )
    assert typed["value"] and typed["modality"] == "pointer", typed
    rd.click_point(automation, 18.0, 18.0)
    harness.wait_for(
        automation,
        "return document.activeElement?.getAttribute('data-testid')==='provider-dirty-continue';",
        "dirty dialog initial focus",
    )
    pointer_state = automation.eval(
        "const a=document.activeElement;return {active:a?.getAttribute('data-testid'),"
        "modality:document.documentElement.dataset.focusModality,outline:getComputedStyle(a).outlineStyle};"
    )
    assert pointer_state == {
        "active": "provider-dirty-continue",
        "modality": "pointer",
        "outline": "none",
    }, pointer_state
    harness.capture_window(automation, shot_dir / "01-mouse-dirty-dialog-no-ring.png")

    rd.press_tab()
    harness.wait_for(
        automation,
        "return document.activeElement?.getAttribute('data-testid')==='provider-dirty-discard';",
        "trusted Tab on dirty dialog",
    )
    keyboard_state = automation.eval(
        "const a=document.activeElement;return {active:a?.getAttribute('data-testid'),"
        "modality:document.documentElement.dataset.focusModality,outline:getComputedStyle(a).outlineStyle};"
    )
    assert keyboard_state == {
        "active": "provider-dirty-discard",
        "modality": "keyboard",
        "outline": "solid",
    }, keyboard_state
    harness.capture_window(automation, shot_dir / "02-tab-dirty-dialog-ring.png")

    rd.click_selector(automation, "[data-testid=provider-dirty-continue]")
    dom.wait_selector(automation, "[data-testid=provider-dirty-dialog]", "dirty dialog closed by pointer", absent=True)
    rd.click_point(automation, 18.0, 18.0)
    harness.wait_for(
        automation,
        "return document.activeElement?.getAttribute('data-testid')==='provider-dirty-continue';",
        "dirty dialog refocused",
    )
    rd.press_keycode(KEY_ESC)
    dom.wait_selector(automation, "[data-testid=provider-dirty-dialog]", "dirty dialog closed by Escape", absent=True)
    assert dom.exists(automation, "[data-testid=provider-manager-dialog]")
    rd.click_point(automation, 18.0, 18.0)
    dom.wait_selector(automation, "[data-testid=provider-dirty-discard]", "dirty discard visible", visible=True)
    rd.click_selector(automation, "[data-testid=provider-dirty-discard]")
    dom.wait_selector(automation, "[data-testid=provider-manager-dialog]", "provider manager closed", absent=True)


def _verify_focus_rings(automation: harness.Automation, rd: RemoteDesktopSession, media_dir: Path, shot_dir: Path) -> None:
    dom.create_project(automation, "焦点环验收")
    provider_id = _ensure_minimax(automation)
    _verify_provider_dirty_modality(automation, rd, shot_dir)
    dom.click(automation, "[data-testid=zoom-level]")
    harness.wait_for(automation, "return Math.abs(Number(document.querySelector('[data-testid=workspace]').dataset.viewportZoom)-1)<0.01;", "zoom 1.0")

    bright_path = write_png(media_dir / "bright.png", 820, 440, (250, 250, 250))
    dark_path = write_png(media_dir / "dark.png", 820, 440, (8, 9, 12))
    video_path = media_dir / "bright.mp4"
    make_mp4(video_path, color="0xffffff", duration=1.2)

    bright_id = dom.add_node_at(automation, "image", 120, 150)
    dark_id = dom.add_node_at(automation, "image", 430, 150)
    video_id = dom.add_node_at(automation, "video", 740, 150)
    audio_id = dom.add_node_at(automation, "audio", 120, 470)
    version_image_id = dom.add_node_at(automation, "image", 740, 470)

    dom.import_node_media(automation, bright_id, bright_path)
    dom.import_node_media(automation, dark_id, dark_path)
    dom.import_node_media(automation, video_id, video_path)
    harness.wait_for(automation, f"const v=document.querySelector('[data-id=\"{video_id}\"] video');return !!v&&v.readyState>=1;", "video metadata")

    dom.open_config(automation, audio_id)
    dom.choose_model(automation, provider_id, "speech-2.8-turbo")
    dom.set_prompt(automation, "焦点环音频一")
    dom.wait_config(automation, audio_id, lambda d: dom.config_prompt_text(d) == "焦点环音频一", "audio prompt one")
    _generate_version(automation, audio_id, 1, "audio one")
    dom.set_prompt(automation, "焦点环音频二")
    dom.wait_config(automation, audio_id, lambda d: dom.config_prompt_text(d) == "焦点环音频二", "audio prompt two")
    audio_versions = _generate_version(automation, audio_id, 2, "audio two")
    dom.close_config(automation)

    dom.open_config(automation, version_image_id)
    dom.choose_model(automation, provider_id, "image-01")
    dom.set_prompt(automation, "焦点环图片一")
    dom.wait_config(automation, version_image_id, lambda d: dom.config_prompt_text(d) == "焦点环图片一", "image prompt one")
    _generate_version(automation, version_image_id, 1, "image one")
    dom.set_prompt(automation, "焦点环图片二")
    dom.wait_config(automation, version_image_id, lambda d: dom.config_prompt_text(d) == "焦点环图片二", "image prompt two")
    image_versions = _generate_version(automation, version_image_id, 2, "image two")
    dom.close_config(automation)

    # 真实指针悬停并点击不产生键盘焦点环，随后的可信 Tab 往返立即切换为键盘模态
    if not automation.eval("return document.hasFocus();"):
        rd.press_tab()
        harness.wait_for(automation, "return document.hasFocus();", "window focus before pointer ring check")
    automation.eval(
        "const el=document.querySelector('[data-testid=zoom-fit]');if(!el)throw new Error('missing zoom-fit');"
        "if(document.activeElement===el)el.blur();el.scrollIntoView({block:'nearest',inline:'nearest'});return true;"
    )
    center = automation.eval(
        "const r=document.querySelector('[data-testid=zoom-fit]').getBoundingClientRect();"
        "return {x:r.left+r.width/2,y:r.top+r.height/2};"
    )
    rd.move_pointer(automation, float(center["x"]), float(center["y"]))
    harness.wait_for(
        automation,
        "const el=document.querySelector('[data-testid=zoom-fit]');return !!el&&el.matches(':hover');",
        "trusted pointer hover",
    )
    clear_pointer_log(automation)
    rd.click_selector(automation, "[data-testid=zoom-fit]", button=BTN_LEFT)
    clicked = harness.wait_until(
        lambda: next((
            e for e in read_pointer_log(automation) if e["trusted"] and e["type"] == "click" and e["target"] == "zoom-fit"
        ), None),
        "trusted pointer click on zoom-fit",
    )
    pointer_focus = automation.eval(
        "const el=document.querySelector('[data-testid=zoom-fit]');"
        "return {active:document.activeElement===el,"
        "modality:document.documentElement.dataset.focusModality??null,outline:getComputedStyle(el).outlineStyle};"
    )
    assert pointer_focus == {"active": True, "modality": "pointer", "outline": "none"}, (pointer_focus, clicked)

    tab_roundtrip(automation, rd, "[data-testid=zoom-fit]", "global dark focus")
    _assert_global_ring(_computed_style(automation, "[data-testid=zoom-fit]"), "global focus")

    # 画布节点主卡：指针点击无焦点环，键盘焦点落在节点容器时显示全局暗底焦点环
    node_card = f'[data-id="{bright_id}"] .node-main-card'
    rd.click_selector(automation, node_card)
    harness.wait_for(
        automation,
        "return document.documentElement.dataset.focusModality==='pointer';",
        "pointer modality after node click",
    )
    pointer_node_style = _computed_style(automation, node_card)
    assert pointer_node_style["outlineStyle"] == "none", pointer_node_style
    tab_roundtrip(automation, rd, f'.react-flow__node[data-id="{bright_id}"]', "canvas node keyboard focus")
    keyboard_node_style = _computed_style(automation, node_card)
    assert keyboard_node_style["outlineStyle"] == "solid", keyboard_node_style
    assert keyboard_node_style["outlineWidth"] == "2px", keyboard_node_style
    assert "244, 246, 250" in keyboard_node_style["outlineColor"], keyboard_node_style
    node_ring_alpha = _alpha_of(keyboard_node_style["outlineColor"])
    assert node_ring_alpha is not None and abs(node_ring_alpha - 0.56) < 0.02, keyboard_node_style
    harness.capture_window(automation, shot_dir / "05-canvas-node-keyboard-ring.png")

    audio_play = f"[data-testid=audio-play-{audio_id}]"
    tab_roundtrip(automation, rd, audio_play, "canvas audio play")
    _assert_ring(_computed_style(automation, audio_play), "canvas audio play")
    dom.click(automation, audio_play)
    dom.wait_selector(automation, f"[data-testid=audio-scrubber-{audio_id}]", "audio scrubber visible", visible=True)
    audio_scrubber = f"[data-testid=audio-scrubber-{audio_id}] [role=slider]"
    tab_roundtrip(automation, rd, audio_scrubber, "canvas audio scrubber")
    _assert_ring(_computed_style(automation, audio_scrubber), "canvas audio scrubber")

    video_play = f"[data-testid=video-play-{video_id}]"
    tab_roundtrip(automation, rd, video_play, "canvas video play")
    _assert_ring(_computed_style(automation, video_play), "canvas video play", allow_inset_rim=True)
    dom.click(automation, video_play)
    dom.wait_selector(automation, f"[data-testid=video-scrubber-{video_id}]", "video scrubber visible")
    video_scrubber = f"[data-testid=video-scrubber-{video_id}] [role=slider]"
    tab_roundtrip(automation, rd, video_scrubber, "canvas video scrubber")
    _assert_ring(_computed_style(automation, video_scrubber), "canvas video scrubber")
    dom.click(automation, video_play)

    for key, nid, bright in (("bright", bright_id, True), ("dark", dark_id, False)):
        _open_viewer_card(automation, nid)
        harness.wait_for(automation, "const img=document.querySelector('[data-testid=media-viewer-stage] img');return !!img&&img.complete&&img.naturalWidth>0;", f"{key} viewer image")
        tab_roundtrip(automation, rd, "[data-testid=media-viewer-stage]", f"{key} stage")
        stage_elem = _computed_style(automation, "[data-testid=media-viewer-stage]")
        stage_after = _computed_style(automation, "[data-testid=media-viewer-stage]", "::after")
        assert stage_elem["outlineStyle"] == "none", (key, stage_elem)
        assert stage_after["opacity"] == "1" and "8, 9, 12" in stage_after["boxShadow"] and "244, 246, 250" in stage_after["boxShadow"], (key, stage_after)
        sample_stage_edge(automation, shot_dir / f"{key}-stage-focus.png", bright=bright)
        export_tool = "[data-testid=viewer-stage-tools] button[aria-label=另存为]"
        tab_roundtrip(automation, rd, export_tool, f"{key} stage export tool")
        _assert_ring(_computed_style(automation, export_tool), f"{key} stage export tool")
        dom.close_viewer(automation)

    _open_viewer_card(automation, video_id)
    for sel, lbl in (("[data-testid=viewer-video-play]", "viewer video play"), ("[data-testid=viewer-video-scrubber] [role=slider]", "viewer video scrubber")):
        tab_roundtrip(automation, rd, sel, lbl)
        _assert_ring(_computed_style(automation, sel), lbl)
    automation.eval("document.querySelector('[data-testid=viewer-volume-mute]').focus();return true;")
    rd.press_tab()
    time.sleep(0.18)
    assert automation.eval("return Boolean(document.activeElement?.closest('.volume-thumb')) && document.activeElement.matches(':focus-visible');")
    _assert_ring(_computed_style(automation, "[data-testid=media-viewer-stage] .volume-track"), "viewer volume track")
    dom.close_viewer(automation)

    _open_viewer_card(automation, version_image_id)
    dom.wait_selector(automation, "[data-testid=viewer-metadata-toggle]", "version image metadata tool")
    for sel, lbl in (("[data-testid=viewer-metadata-toggle]", "viewer stage metadata tool"), ("[data-testid=viewer-stage-tools] button[aria-label=另存为]", "viewer stage export tool")):
        tab_roundtrip(automation, rd, sel, lbl)
        _assert_ring(_computed_style(automation, sel), lbl)
    dom.close_viewer(automation)

    dom.click(automation, f"[data-testid=version-trigger-{version_image_id}]")
    dom.wait_selector(automation, f"[data-testid=version-strip-{version_image_id}]", "image version strip")
    v1_id = image_versions[0]["id"]
    thumb = f'[data-version-id="{v1_id}"]'
    selected_id = image_versions[-1]["id"]
    selected_thumb = f'[data-version-id="{selected_id}"]'
    rd.click_selector(automation, f"{selected_thumb} .version-thumbnail-select")
    pointer_thumb = automation.eval(
        "const a=document.activeElement;return {modality:document.documentElement.dataset.focusModality,"
        "active:a instanceof Element&&a.classList.contains('version-thumbnail-select')};"
    )
    assert pointer_thumb == {"modality": "pointer", "active": True}, pointer_thumb
    mouse_thumb_style = _computed_style(automation, selected_thumb, "::before")
    assert "244, 246, 250" not in mouse_thumb_style["boxShadow"], mouse_thumb_style
    harness.capture_window(automation, shot_dir / "03-mouse-version-thumb-no-ring.png")
    tab_roundtrip(automation, rd, f"{selected_thumb} .version-thumbnail-select", "selected version thumbnail")
    keyboard_thumb_style = _computed_style(automation, selected_thumb, "::before")
    assert (
        "8, 9, 12" in keyboard_thumb_style["boxShadow"]
        and "244, 246, 250" in keyboard_thumb_style["boxShadow"]
    ), keyboard_thumb_style
    harness.capture_window(automation, shot_dir / "04-tab-version-thumb-ring.png")

    tab_roundtrip(automation, rd, f"{thumb} .version-thumbnail-select", "version thumbnail")
    thumb_before = _computed_style(automation, thumb, "::before")
    assert "8, 9, 12" in thumb_before["boxShadow"] and "244, 246, 250" in thumb_before["boxShadow"], thumb_before

    del_sel = f"[data-testid=version-delete-{v1_id}]"
    tab_roundtrip(automation, rd, del_sel, "version delete")
    _assert_ring(_computed_style(automation, del_sel), "version delete", inset=True)
    clearance = automation.eval(
        f"const b=document.querySelector({json.dumps(del_sel)}).getBoundingClientRect(),"
        f"f=document.querySelector({json.dumps(del_sel)}).closest('.version-thumbnail').getBoundingClientRect();"
        "return {left:b.left-f.left,top:b.top-f.top,right:f.right-b.right,bottom:f.bottom-b.bottom};"
    )
    assert all(v >= 0 for v in clearance.values()), clearance

    apply_sel = f"[data-testid=version-apply-{v1_id}]"
    tab_roundtrip(automation, rd, apply_sel, "version apply")
    _assert_ring(_computed_style(automation, apply_sel), "version apply", inset=True)

    dom.click(automation, f"[data-testid=version-trigger-{audio_id}]")
    dom.wait_selector(automation, f"[data-testid=audio-version-drawer-{audio_id}]", "audio version drawer")
    av1_id = audio_versions[0]["id"]
    for sel, lbl in (
        (f'[data-version-id="{av1_id}"]', "audio version track"),
        (f"[data-testid=version-audio-play-{av1_id}]", "audio version play"),
        (f"[data-testid=version-apply-{av1_id}]", "audio version apply"),
        (f"[data-testid=version-delete-{av1_id}]", "audio version delete"),
    ):
        tab_roundtrip(automation, rd, sel, lbl)
        _assert_ring(_computed_style(automation, sel), lbl)

    # 减弱动态效果下：音频抽屉操作槽下一帧即达目标几何且底部合并回执 TTL 正常生效
    rd.move_pointer(automation, 16.0, 16.0)
    automation.eval("document.activeElement?.blur?.();return true;")
    collapsed_actions = automation.eval(
        f"const d=document.querySelector('[data-testid=audio-version-drawer-{audio_id}]');"
        "const a=d.querySelector('.audio-version-actions');"
        "await new Promise(requestAnimationFrame);await new Promise(requestAnimationFrame);"
        "return {dur:getComputedStyle(a).transitionDuration,ow:a.offsetWidth,w:a.getBoundingClientRect().width};"
    )
    assert collapsed_actions["ow"] == 0 and collapsed_actions["w"] < 0.5, collapsed_actions
    drawer_pt = automation.eval(
        f"const r=document.querySelector('[data-testid=audio-version-drawer-{audio_id}]').getBoundingClientRect();"
        "return {x:r.left+r.width/2,y:r.top+16};"
    )
    rd.move_pointer(automation, float(drawer_pt["x"]), float(drawer_pt["y"]))
    expanded_actions = automation.eval(
        f"const a=document.querySelector('[data-testid=audio-version-drawer-{audio_id}] .audio-version-actions');"
        "const zoom=Number(document.querySelector('[data-testid=workspace]')?.dataset.viewportZoom||'1')||1;"
        "await new Promise(requestAnimationFrame);await new Promise(requestAnimationFrame);"
        "return {dur:getComputedStyle(a).transitionDuration,ow:a.offsetWidth,w:a.getBoundingClientRect().width,zoom};"
    )
    assert float(expanded_actions["dur"].rstrip("s")) <= 0.001, expanded_actions
    assert expanded_actions["ow"] == 38, expanded_actions
    assert abs(expanded_actions["w"] - 38 * expanded_actions["zoom"]) <= 1.0, expanded_actions
    av2_id = audio_versions[-1]["id"]
    rd.click_selector(automation, f"[data-testid=version-apply-{av2_id}]")
    dom.wait_selector(automation, "[data-testid=config-overwrite-confirm]", "reduced motion apply confirm")
    dom.click(automation, "[data-testid=config-overwrite-confirm]")
    dom.wait_selector(automation, "[data-testid=config-overwrite-dialog]", "reduced motion apply dialog close", absent=True)
    dom.wait_selector(automation, "[data-testid=config-apply-notice]", "reduced motion receipt mounted")
    assert "当前配置已与 V2 一致" in dom.text_of(automation, "[data-testid=config-apply-notice]")
    dom.wait_selector(automation, "[data-testid=config-apply-notice]", "reduced motion receipt auto-dismiss", absent=True, timeout=6.0)
    dom.click(automation, f"[data-testid=version-collapse-{audio_id}]")
    dom.wait_selector(automation, f"[data-testid=audio-version-drawer-{audio_id}]", "audio drawer collapse", absent=True)

    offenders = automation.eval(
        "return [...document.querySelectorAll('body *')].filter(el=>parseFloat(getComputedStyle(el).fontSize)<11)"
        ".map(el=>({tag:el.tagName,cls:el.className?.toString?.()??'',size:getComputedStyle(el).fontSize}));"
    )
    assert not offenders, offenders

    # 验证真实 WebKitGTK 渲染下通过 [data-theme] 覆写语义变量时关键组件的计算样式实时跟随切换
    dom.wait_for_saved(automation)
    theme_probe = automation.eval(
        "const root=document.documentElement,status=document.querySelector('[data-testid=save-status]'),ctrl=document.querySelector('[data-testid=canvas-view-controls]');"
        "const mutedProbe=document.createElement('span');mutedProbe.className='text-ink-muted';mutedProbe.textContent='probe';"
        "document.body.appendChild(mutedProbe);"
        "const st=document.createElement('style');"
        "try{"
        "const before={color:status?getComputedStyle(status).color:null,muted:getComputedStyle(mutedProbe).color,bg:ctrl?getComputedStyle(ctrl).backgroundColor:null};"
        "st.textContent=':root[data-theme=e2e-override]{--status-done:rgb(18, 52, 86);--ink-muted:rgb(120, 45, 90);--surface-glass-hud:rgb(34, 51, 68);}';"
        "document.head.appendChild(st);root.setAttribute('data-theme','e2e-override');"
        "await new Promise(requestAnimationFrame);await new Promise(requestAnimationFrame);"
        "const after={color:status?getComputedStyle(status).color:null,muted:getComputedStyle(mutedProbe).color,bg:ctrl?getComputedStyle(ctrl).backgroundColor:null};"
        "return {state:status?.dataset?.state??null,before,after};"
        "}finally{root.removeAttribute('data-theme');st.remove();mutedProbe.remove();}"
    )
    assert (
        theme_probe["state"] == "saved"
        and theme_probe["before"] != theme_probe["after"]
        and theme_probe["after"]["color"] == "rgb(18, 52, 86)"
        and theme_probe["after"]["muted"] == "rgb(120, 45, 90)"
        and theme_probe["after"]["bg"] == "rgb(34, 51, 68)"
    ), theme_probe


def run(ctx: harness.SuiteContext) -> None:
    """运行域 8 桌面无头验收（减弱动态即时卸载 + 可信 Tab 双层焦点环像素对比 + HiDPI 90Hz 拖拽门禁）"""
    with FakeProviderServer(e2e_mode="sync_media") as fake:

        def run_first(automation: harness.Automation, _window: int, _pid: int, temp_path: Path, env: dict[str, str]) -> tuple[str, str]:
            shot_dir = ctx.artifacts_dir or (temp_path / "shots")
            shot_dir.mkdir(parents=True, exist_ok=True)
            dom.wait_selector(automation, "[data-testid=new-project-button]", "home page loaded")
            with RemoteDesktopSession(env) as rd:
                install_focus_probe(automation)
                project_id, text_node_id = _verify_reduced_motion_and_home_tab(automation, rd)
                _verify_focus_rings(automation, rd, temp_path / "focus-media", shot_dir)
            ctx.capture_scene(automation, "a11y-focus-rings.png")
            dom.flush_pending(automation)
            automation.menu("文件", "退出 Kurobako")
            return project_id, text_node_id

        def run_restart(automation: harness.Automation, _window: int, _pid: int, state: tuple[str, str], _temp_path: Path, _env: dict[str, str]) -> None:
            project_id, text_node_id = state
            dom.wait_selector(automation, "[data-testid=project-list]", "project list after restart")
            _assert_reduced_motion(automation, "reduced motion preference after restart")
            dom.open_project(automation, project_id)
            dom.wait_selector(automation, ".ticket-canvas", "workspace after restart")
            dom.open_text_editor(automation, text_node_id)
            assert "减弱动态效果正文" in automation.eval("return document.querySelector('.text-editor-window .tiptap')?.innerText??'';")
            dom.close_text_editor(automation)
            ctx.capture_screenshot(automation)
            dom.flush_pending(automation)
            automation.menu("文件", "退出 Kurobako")

        harness.run_two_phase_suite(
            ctx,
            run_first,
            run_restart,
            prepare_environment=configure_reduced_motion,
            env_overrides={"KUROBAKO_E2E_DRIVER": "loopback", "KUROBAKO_E2E_PROVIDER_URL": fake.base_url},
        )
    _verify_hidpi_high_refresh_drag(ctx)


class _DrmModeInfo(ctypes.Structure):
    _fields_ = [
        ("clock", ctypes.c_uint32),
        ("hdisplay", ctypes.c_uint16),
        ("hsync_start", ctypes.c_uint16),
        ("hsync_end", ctypes.c_uint16),
        ("htotal", ctypes.c_uint16),
        ("hskew", ctypes.c_uint16),
        ("vdisplay", ctypes.c_uint16),
        ("vsync_start", ctypes.c_uint16),
        ("vsync_end", ctypes.c_uint16),
        ("vtotal", ctypes.c_uint16),
        ("vscan", ctypes.c_uint16),
        ("vrefresh", ctypes.c_uint32),
        ("flags", ctypes.c_uint32),
        ("type", ctypes.c_uint32),
        ("name", ctypes.c_char * 32),
    ]


class _DrmModeRes(ctypes.Structure):
    _fields_ = [
        ("count_fbs", ctypes.c_int),
        ("fbs", ctypes.POINTER(ctypes.c_uint32)),
        ("count_crtcs", ctypes.c_int),
        ("crtcs", ctypes.POINTER(ctypes.c_uint32)),
        ("count_connectors", ctypes.c_int),
        ("connectors", ctypes.POINTER(ctypes.c_uint32)),
        ("count_encoders", ctypes.c_int),
        ("encoders", ctypes.POINTER(ctypes.c_uint32)),
        ("min_width", ctypes.c_uint32),
        ("max_width", ctypes.c_uint32),
        ("min_height", ctypes.c_uint32),
        ("max_height", ctypes.c_uint32),
    ]


class _DrmModeCrtc(ctypes.Structure):
    _fields_ = [
        ("crtc_id", ctypes.c_uint32),
        ("buffer_id", ctypes.c_uint32),
        ("x", ctypes.c_uint32),
        ("y", ctypes.c_uint32),
        ("width", ctypes.c_uint32),
        ("height", ctypes.c_uint32),
        ("mode_valid", ctypes.c_int),
        ("mode", _DrmModeInfo),
        ("gamma_size", ctypes.c_int),
    ]


class _DrmModeEncoder(ctypes.Structure):
    _fields_ = [
        ("encoder_id", ctypes.c_uint32),
        ("encoder_type", ctypes.c_uint32),
        ("crtc_id", ctypes.c_uint32),
        ("possible_crtcs", ctypes.c_uint32),
        ("possible_clones", ctypes.c_uint32),
    ]


class _DrmModeConnector(ctypes.Structure):
    _fields_ = [
        ("connector_id", ctypes.c_uint32),
        ("encoder_id", ctypes.c_uint32),
        ("connector_type", ctypes.c_uint32),
        ("connector_type_id", ctypes.c_uint32),
        ("connection", ctypes.c_int),
        ("mmWidth", ctypes.c_uint32),
        ("mmHeight", ctypes.c_uint32),
        ("subpixel", ctypes.c_int),
        ("count_modes", ctypes.c_int),
        ("modes", ctypes.POINTER(_DrmModeInfo)),
        ("count_props", ctypes.c_int),
        ("props", ctypes.POINTER(ctypes.c_uint32)),
        ("prop_values", ctypes.POINTER(ctypes.c_uint64)),
        ("count_encoders", ctypes.c_int),
        ("encoders", ctypes.POINTER(ctypes.c_uint32)),
    ]


def _mode_vrefresh(mode: _DrmModeInfo) -> int:
    if mode.vrefresh > 0:
        return int(mode.vrefresh)
    if mode.htotal > 0 and mode.vtotal > 0 and mode.clock > 0:
        return round((mode.clock * 1000.0) / (mode.htotal * mode.vtotal))
    return 0


def _detect_high_refresh_connector(min_hz: int = 85) -> str | None:
    try:
        libdrm = ctypes.CDLL("libdrm.so.2")
        libdrm.drmModeGetResources.restype = ctypes.POINTER(_DrmModeRes)
        libdrm.drmModeGetConnector.restype = ctypes.POINTER(_DrmModeConnector)
        libdrm.drmModeGetEncoder.restype = ctypes.POINTER(_DrmModeEncoder)
        libdrm.drmModeGetCrtc.restype = ctypes.POINTER(_DrmModeCrtc)
        libdrm.drmModeGetConnectorTypeName.restype = ctypes.c_char_p
        for card in sorted(Path("/dev/dri").glob("card*")):
            if not os.access(card, os.R_OK):
                continue
            fd = os.open(card, os.O_RDONLY)
            res = None
            try:
                res = libdrm.drmModeGetResources(fd)
                if not res:
                    continue
                for idx in range(res.contents.count_connectors):
                    conn = libdrm.drmModeGetConnector(fd, res.contents.connectors[idx])
                    if not conn:
                        continue
                    try:
                        if conn.contents.connection != 1:
                            continue
                        tname = libdrm.drmModeGetConnectorTypeName(conn.contents.connector_type)
                        if not tname:
                            continue
                        cname = f"{tname.decode()}-{conn.contents.connector_type_id}"
                        if conn.contents.encoder_id:
                            enc = libdrm.drmModeGetEncoder(fd, conn.contents.encoder_id)
                            if enc:
                                try:
                                    if enc.contents.crtc_id:
                                        crtc = libdrm.drmModeGetCrtc(fd, enc.contents.crtc_id)
                                        if crtc:
                                            try:
                                                if crtc.contents.mode_valid and _mode_vrefresh(crtc.contents.mode) >= min_hz:
                                                    return cname
                                            finally:
                                                libdrm.drmModeFreeCrtc(crtc)
                                finally:
                                    libdrm.drmModeFreeEncoder(enc)
                        for m_idx in range(conn.contents.count_modes):
                            if _mode_vrefresh(conn.contents.modes[m_idx]) >= min_hz:
                                return cname
                    finally:
                        libdrm.drmModeFreeConnector(conn)
            finally:
                if res:
                    libdrm.drmModeFreeResources(res)
                os.close(fd)
    except OSError:
        pass

    for entry in sorted(Path("/sys/class/drm").glob("card*-*")):
        status_path, modes_path = entry / "status", entry / "modes"
        if not (status_path.is_file() and modes_path.is_file()):
            continue
        if status_path.read_text(errors="replace").strip() != "connected":
            continue
        for line in modes_path.read_text(errors="replace").splitlines():
            if (match := re.search(r"@(\d+)", line)) and int(match.group(1)) >= min_hz:
                return re.sub(r"^card\d+-", "", entry.name)
    return None


def _compile_plug_bridge(so_path: Path, connector: str) -> Path:
    code = (
        "#define _GNU_SOURCE\n"
        "#include <dlfcn.h>\n"
        "#include <string.h>\n"
        "extern char *g_strdup(const char *);\n"
        "extern void g_free(void *);\n"
        "char *gdk_screen_get_monitor_plug_name(void *screen, int monitor_num) {\n"
        '    char *(*orig)(void *, int) = dlsym(RTLD_NEXT, "gdk_screen_get_monitor_plug_name");\n'
        "    char *name = orig ? orig(screen, monitor_num) : NULL;\n"
        f'    if (name && strcmp(name, "Meta-0") == 0) {{ g_free(name); return g_strdup({json.dumps(connector)}); }}\n'
        "    return name;\n"
        "}\n"
    )
    subprocess.run(["cc", "-shared", "-fPIC", "-O2", "-x", "c", "-", "-ldl", "-o", str(so_path)], input=code, text=True, check=True)
    return so_path


def _apply_fractional_scale(env: dict[str, str], target_scale: float = 1.6666666) -> float:
    import dbus

    subprocess.run(["gdbus", "wait", "--session", "--timeout", "10", "org.gnome.Mutter.DisplayConfig"], env=env, check=True)
    bus = dbus.bus.BusConnection(env["DBUS_SESSION_BUS_ADDRESS"])
    try:
        dc = dbus.Interface(bus.get_object("org.gnome.Mutter.DisplayConfig", "/org/gnome/Mutter/DisplayConfig"), "org.gnome.Mutter.DisplayConfig")
        serial, monitors, _logical, _props = dc.GetCurrentState()
        mon_id, modes, _mprops = monitors[0]
        connector = str(mon_id[0])
        current_mode = next((m for m in modes if m[6].get("is-current")), modes[0])
        mode_id = str(current_mode[0])
        supported = [float(s) for s in current_mode[5]]
        chosen = min(supported, key=lambda s: abs(s - target_scale))
        dc.ApplyMonitorsConfig(
            dbus.UInt32(serial),
            dbus.UInt32(1),
            [(dbus.Int32(0), dbus.Int32(0), dbus.Double(chosen), dbus.UInt32(0), dbus.Boolean(True), [(dbus.String(connector), dbus.String(mode_id), dbus.Dictionary({}, signature="sv"))])],
            dbus.Dictionary({}, signature="sv"),
        )
        return chosen
    finally:
        bus.close()


def _assert_wayland_drag_log(log_path: Path, drag_start_offset: int, drag_end_offset: int, *, high_refresh_active: bool) -> None:
    full_text = log_path.read_text(errors="replace")
    critical_lines = [
        line for line in full_text.splitlines() if re.search(r"gtk-critical|glib-gobject-critical|gtk_is_widget", line, re.IGNORECASE)
    ]
    assert not critical_lines, critical_lines[:10]
    assert re.search(r"zwp_linux_buffer_params_v1#\d+\.create_immed\(", full_text), "missing zwp_linux_buffer_params_v1 create_immed"

    drag_text = log_path.read_bytes()[drag_start_offset:drag_end_offset].decode("utf-8", errors="replace")
    damage_pattern = re.compile(
        r"^\[(\d+):(\d+):(\d+)\.(\d+)\]\s+\{Default Queue\}\s+->\s+wl_surface#(\d+)\.damage\("
    )
    commit_pattern = re.compile(r"^\[(\d+):(\d+):(\d+)\.(\d+)\]\s+\{[^}]+\}\s+->\s+wl_surface#(\d+)\.commit\(")
    damage_counts: dict[str, int] = {}
    commit_times: dict[str, list[float]] = {}
    day_offset = 0.0
    prev_raw: float | None = None
    for line in drag_text.splitlines():
        is_damage = False
        match = damage_pattern.match(line)
        if match:
            is_damage = True
        else:
            match = commit_pattern.match(line)
        if not match:
            continue
        hh, mm, ss, usec, sid = match.groups()
        raw_sec = int(hh) * 3600 + int(mm) * 60 + int(ss) + int(usec) / 1_000_000.0
        if prev_raw is not None and prev_raw - raw_sec > 43200.0:
            day_offset += 86400.0
        if prev_raw is not None and day_offset > 0.0 and raw_sec - prev_raw > 43200.0:
            ts = raw_sec + day_offset - 86400.0
        else:
            prev_raw = raw_sec
            ts = raw_sec + day_offset
        if is_damage:
            damage_counts[sid] = damage_counts.get(sid, 0) + 1
        else:
            commit_times.setdefault(sid, []).append(ts)

    damaged_surfaces = {sid for sid, cnt in damage_counts.items() if cnt > 0}
    assert damaged_surfaces, "missing {Default Queue} -> wl_surface#...damage( during drag"
    main_sid = max(damaged_surfaces, key=lambda sid: (len(commit_times.get(sid, [])), damage_counts[sid]))
    commits = sorted(commit_times.get(main_sid, []))
    intervals_ms = [(t2 - t1) * 1000.0 for t1, t2 in zip(commits, commits[1:])]
    assert len(intervals_ms) >= 10, (main_sid, len(commits), intervals_ms)
    wl_p50 = statistics.median(intervals_ms)
    if high_refresh_active:
        assert wl_p50 <= 12.5, f"wlP50={wl_p50:.2f}ms exceeded 12.5ms for wl_surface#{main_sid}"


def _verify_hidpi_high_refresh_drag(ctx: harness.SuiteContext) -> None:
    render_node = Path("/dev/dri/renderD128")
    if not (render_node.exists() and os.access(render_node, os.R_OK | os.W_OK)):
        return

    with ctx.make_temp_dir("kb-motion-90hz-") as temp:
        temp_path = Path(temp)
        sock_path, log_path = temp_path / "automation.sock", temp_path / "hidpi-drag.log"
        env = harness.make_app_env(os.environ.copy(), temp_path / "config", temp_path / "data", sock_path, extra=ctx.extra_env)

        def prepare_hidpi(_t_path: Path, target_env: dict[str, str]) -> None:
            target_env.pop("KUROBAKO_E2E_CONTENT_SIZE", None)
            state_path = Path(target_env["XDG_CONFIG_HOME"]) / "Kurobako" / "window-state.json"
            state_path.parent.mkdir(parents=True, exist_ok=True)
            state_path.write_text(json.dumps({"main": {"x": 26, "y": 23, "width": 1239, "height": 671, "maximized": True}}))

        with harness.isolated_desktop(
            temp_path, env, prepare_environment=prepare_hidpi, monitor_size="2880x1800@90", disable_dmabuf=False
        ):
            _apply_fractional_scale(env, 1.6666666)
            connector = _detect_high_refresh_connector(min_hz=85)
            app_env = {**env, "WAYLAND_DEBUG": "client"}
            app_env.pop("KUROBAKO_E2E_CONTENT_SIZE", None)
            bridge_so: Path | None = None
            if connector and shutil.which("cc"):
                bridge_so = _compile_plug_bridge(temp_path / "plug_bridge.so", connector)
                existing_preload = app_env.get("LD_PRELOAD", "")
                app_env["LD_PRELOAD"] = f"{bridge_so}:{existing_preload}" if existing_preload else str(bridge_so)
            bridge_active = bool(bridge_so)

            drag_start_offset, drag_end_offset = 0, 0
            with harness.app_session(ctx.app, app_env, sock_path, log_path) as session:
                automation = session.automation
                dom.wait_selector(automation, "[data-testid=new-project-button]", "home page loaded for HiDPI 90Hz")
                dom.create_project(automation, f"E2E 90Hz 拖拽 {time.strftime('%H%M%S')}")
                node_id = dom.add_node(automation, "image")
                harness.wait_for(automation, "return window.devicePixelRatio === 2;", "devicePixelRatio == 2")

                bg_info = automation.eval(
                    "const bg=document.querySelector('.ticket-canvas .react-flow__background');"
                    "if(!bg)throw new Error('missing .react-flow__background');"
                    "const r=bg.getBoundingClientRect(),s=getComputedStyle(bg);"
                    "return {width:r.width,height:r.height,contain:s.contain,pointerEvents:s.pointerEvents};"
                )
                assert bg_info["width"] > 800 and bg_info["height"] > 500, bg_info
                assert bg_info["contain"] == "strict" and bg_info["pointerEvents"] == "none", bg_info

                with RemoteDesktopSession(env) as rd:
                    if not automation.eval("return document.hasFocus();"):
                        rd.press_tab()
                        harness.wait_for(automation, "return document.hasFocus();", "window focus before HiDPI drag")
                    rd.calibrate_pointer(automation)
                    target = automation.eval(
                        f"const c=document.querySelector('[data-id=\"{node_id}\"] .node-main-card');"
                        "if(!c)throw new Error('missing node-main-card');"
                        "const r=c.getBoundingClientRect(),x=r.left+r.width*0.5,y=r.top+r.height*0.5;"
                        f"const h=document.elementFromPoint(x,y);if(!h||!h.closest('[data-id=\"{node_id}\"]'))throw new Error('node obscured');"
                        "return {x,y,innerWidth,innerHeight};"
                    )
                    rd.move_pointer(automation, float(target["x"]), float(target["y"]))

                    import dbus

                    rd._pressed_buttons.add(BTN_LEFT)
                    try:
                        rd._session.NotifyPointerButton(dbus.Int32(BTN_LEFT), True, timeout=5)
                        rd._notify_motion_relative(12.0, 8.0)
                        assert rd._screen_pos is not None
                        rd._screen_pos = (rd._screen_pos[0] + 12.0, rd._screen_pos[1] + 8.0)
                        dragging_style = harness.wait_until(
                            lambda: automation.eval(
                                f"const el=document.querySelector('[data-id=\"{node_id}\"].react-flow__node.dragging');"
                                "return el?{willChange:getComputedStyle(el).willChange}:null;"
                            ),
                            "node dragging state",
                            timeout=5.0,
                            interval=0.02,
                        )
                        assert dragging_style["willChange"] == "transform", dragging_style

                        base_x, base_y = float(target["x"]) + 12.0, float(target["y"]) + 8.0
                        inner_w, inner_h = float(target["innerWidth"]), float(target["innerHeight"])
                        dir_x = -1.0 if base_x > inner_w * 0.5 else 1.0
                        rx = min(140.0, max(40.0, (base_x - 40.0) if dir_x < 0 else (inner_w - base_x - 40.0)))
                        ry = min(75.0, max(30.0, min(base_y - 40.0, inner_h - base_y - 40.0)))

                        step_dt = 1.0 / 180.0
                        for step in range(24):
                            t = (step + 1) * step_dt
                            dx = dir_x * 6.0 * math.sin(2.0 * math.pi * 2.0 * t)
                            dy = 4.0 * math.cos(2.0 * math.pi * 2.0 * t)
                            rd._notify_motion_relative(dx, dy)
                            rd._screen_pos = (rd._screen_pos[0] + dx, rd._screen_pos[1] + dy)
                            time.sleep(step_dt)

                        automation.eval(
                            f"const el=document.querySelector('[data-id=\"{node_id}\"]');"
                            "const tr=window.__dragTrack={running:true,positions:[]};"
                            "const tick=()=>{if(!tr.running)return;"
                            "const m=new DOMMatrixReadOnly(getComputedStyle(el).transform);"
                            "tr.positions.push({x:m.m41,y:m.m42});requestAnimationFrame(tick);};"
                            "requestAnimationFrame(tick);return true;"
                        )
                        drag_start_offset = log_path.stat().st_size

                        prev_ox, prev_oy = 0.0, 0.0
                        steps = 216  # 1.2s at 180Hz
                        drag_t0 = time.perf_counter()
                        for step in range(1, steps + 1):
                            theta = 2.0 * math.pi * 1.0 * (step / steps)
                            ox = dir_x * rx * (1.0 - math.cos(theta)) * 0.5
                            oy = ry * math.sin(theta)
                            dx, dy = ox - prev_ox, oy - prev_oy
                            prev_ox, prev_oy = ox, oy
                            rd._notify_motion_relative(dx, dy)
                            rd._screen_pos = (rd._screen_pos[0] + dx, rd._screen_pos[1] + dy)
                            next_at = drag_t0 + step * step_dt
                            if (rem := next_at - time.perf_counter()) > 0:
                                time.sleep(rem)

                        time.sleep(0.03)
                        drag_end_offset = log_path.stat().st_size
                        positions = automation.eval(
                            "window.__dragTrack.running=false;return window.__dragTrack.positions;"
                        )
                    finally:
                        rd._release_pointer_button(BTN_LEFT, swallow_errors=False)

                    dom.wait_selector(automation, f'[data-id="{node_id}"].react-flow__node.dragging', "dragging class removed", absent=True)
                    after_will_change = automation.eval(
                        f"return getComputedStyle(document.querySelector('[data-id=\"{node_id}\"]')).willChange;"
                    )
                    assert after_will_change == "auto", after_will_change
                    uniq_pos = {(round(float(p["x"]), 1), round(float(p["y"]), 1)) for p in positions}
                    assert len(uniq_pos) >= 45, (len(uniq_pos), len(positions))

                dom.flush_pending(automation)
                automation.menu("文件", "退出 Kurobako")
                harness.wait_for_exit(session.process, timeout=10.0)

            _assert_wayland_drag_log(log_path, drag_start_offset, drag_end_offset, high_refresh_active=bridge_active)
