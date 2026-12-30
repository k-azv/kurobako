"""域 8：Mutter 可信键盘/指针输入模态与 Tab 双层焦点环像素契约"""

from __future__ import annotations

import json
from pathlib import Path
import re
import time
from typing import Any

from e2e import dom, harness, providers


REQUIRED_CAPABILITIES: tuple[str, ...] = (harness.CAP_TRUSTED_INPUT,)
from e2e.fake_provider import FakeProviderServer
from e2e.media_fixtures import make_mp4, write_png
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


def _ensure_minimax(automation: harness.Automation, base_url: str) -> str:
    return providers.ensure_minimax_provider(
        automation,
        base_url=base_url,
        name="MiniMax 验收账号",
        models=("speech-2.8-turbo", "image-01"),
    )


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


def _verify_home_tab_and_menu_focus(automation: harness.Automation, rd: RemoteDesktopSession) -> tuple[str, str]:
    project_id = dom.create_project(automation, f"E2E 焦点模态 {time.strftime('%H%M%S')}")

    node_id = dom.add_node(automation, "text")
    dom.open_text_editor(automation, node_id)

    btn_style = automation.eval(
        "const b=document.querySelector('[data-testid=close-text-editor]');if(!b)throw new Error('missing done button');"
        "const s=getComputedStyle(b);"
        "return {borderStyle:s.borderTopStyle,borderWidth:s.borderTopWidth,backgroundColor:s.backgroundColor,"
        "color:s.color,fontSize:s.fontSize,fontWeight:s.fontWeight,height:s.height,borderRadius:s.borderRadius};"
    )
    assert btn_style == {
        "borderStyle": "solid",
        "borderWidth": "1px",
        "backgroundColor": "rgb(248, 250, 252)",
        "color": "rgb(8, 9, 12)",
        "fontSize": "11px",
        "fontWeight": "700",
        "height": "28px",
        "borderRadius": "999px",
    }, btn_style

    dom.type_in_editor(automation, "焦点模态正文")
    dom.close_text_editor(automation)
    harness.wait_for(
        automation,
        "return !document.querySelector('.text-editor-window') && document.getElementById('root').inert===false;",
        "focus released after text editor close",
    )
    assert dom.get_node(automation, node_id)["text_body"] == "焦点模态正文"

    dom.open_text_editor(automation, node_id)
    assert "焦点模态正文" in automation.eval("return document.querySelector('.text-editor-window .tiptap')?.innerText??'';")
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
    more_id = f"project-card-more-{project_id}"
    for _ in range(3):
        rd.press_tab()
        time.sleep(0.2)
        if automation.eval("return document.activeElement?.getAttribute('data-testid');") == more_id:
            break
    else:
        raise AssertionError("trusted Tab did not reach the card more actions control")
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
    rd.click_selector(automation, "[data-testid=workspace-settings-button]")
    dom.wait_selector(automation, "[data-testid=settings-modal]", "settings modal by pointer", visible=True)
    rd.click_selector(automation, "[data-testid=settings-nav-providers]")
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
    assert pointer_state == {
        "active": "providers-dirty-continue",
        "modality": "pointer",
        "outline": "none",
    }, pointer_state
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
    assert keyboard_state == {
        "active": "providers-dirty-discard",
        "modality": "keyboard",
        "outline": "solid",
    }, keyboard_state
    harness.capture_window(automation, shot_dir / "02-tab-dirty-dialog-ring.png")

    rd.click_selector(automation, "[data-testid=providers-dirty-continue]")
    dom.wait_selector(automation, "[data-testid=providers-dirty-dialog]", "dirty dialog closed by pointer", absent=True)
    rd.click_point(automation, 18.0, 18.0)
    harness.wait_for(
        automation,
        "return document.activeElement?.getAttribute('data-testid')==='providers-dirty-continue';",
        "dirty dialog refocused",
    )
    rd.press_keycode(KEY_ESC)
    dom.wait_selector(automation, "[data-testid=providers-dirty-dialog]", "dirty dialog closed by Escape", absent=True)
    assert dom.exists(automation, "[data-testid=settings-modal]")
    rd.click_point(automation, 18.0, 18.0)
    dom.wait_selector(automation, "[data-testid=providers-dirty-discard]", "dirty discard visible", visible=True)
    rd.click_selector(automation, "[data-testid=providers-dirty-discard]")
    dom.wait_selector(automation, "[data-testid=settings-modal]", "settings modal closed", absent=True)


def _verify_focus_rings(automation: harness.Automation, rd: RemoteDesktopSession, media_dir: Path, shot_dir: Path, fake_base_url: str) -> None:
    dom.create_project(automation, "焦点环验收")
    provider_id = _ensure_minimax(automation, fake_base_url)
    _verify_provider_dirty_modality(automation, rd, shot_dir)
    dom.click(automation, "[data-testid=zoom-level]")
    harness.wait_for(automation, "return Math.abs(Number(document.querySelector('[data-testid=workspace]').dataset.viewportZoom)-1)<0.01;", "zoom 1.0")

    bright_path = write_png(media_dir / "bright.png", 1040, 640, (250, 250, 250))
    dark_path = write_png(media_dir / "dark.png", 1040, 640, (8, 9, 12))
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
    audio_scrubber = f"[data-testid=audio-scrubber-{audio_id}] input[type=range]"
    tab_roundtrip(automation, rd, audio_scrubber, "canvas audio scrubber")
    _assert_ring(_computed_style(automation, f"[data-testid=audio-scrubber-{audio_id}] .media-scrubber-track"), "canvas audio scrubber")

    video_play = f"[data-testid=video-play-{video_id}]"
    tab_roundtrip(automation, rd, video_play, "canvas video play")
    _assert_ring(_computed_style(automation, video_play), "canvas video play", allow_inset_rim=True)
    dom.click(automation, video_play)
    dom.wait_selector(automation, f"[data-testid=video-scrubber-{video_id}]", "video scrubber visible")
    video_scrubber = f"[data-testid=video-scrubber-{video_id}] input[type=range]"
    tab_roundtrip(automation, rd, video_scrubber, "canvas video scrubber")
    _assert_ring(_computed_style(automation, f"[data-testid=video-scrubber-{video_id}] .media-scrubber-track"), "canvas video scrubber")
    dom.click(automation, video_play)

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
    tab_roundtrip(automation, rd, "[data-testid=viewer-video-play]", "viewer video play")
    _assert_ring(_computed_style(automation, "[data-testid=viewer-video-play]"), "viewer video play")
    tab_roundtrip(automation, rd, "[data-testid=viewer-video-scrubber] input[type=range]", "viewer video scrubber")
    _assert_ring(_computed_style(automation, "[data-testid=viewer-video-scrubber] .media-scrubber-track"), "viewer video scrubber")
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
    # 等待 2×rAF 让移除临时主题覆写后的真实颜色重绘完成，避免随后 capture_scene 拍到残留探针色
    automation.eval(
        "await new Promise(requestAnimationFrame);await new Promise(requestAnimationFrame);return true;"
    )


def run(ctx: harness.SuiteContext) -> None:
    """运行域 8 桌面无头验收（Mutter 可信输入模态、Shift+F10 焦点归还与 Tab 双层焦点环像素对比）"""
    with FakeProviderServer() as fake:

        def run_first(automation: harness.Automation, _window: int, _pid: int, temp_path: Path, env: dict[str, str]) -> tuple[str, str]:
            shot_dir = ctx.artifacts_dir or (temp_path / "shots")
            shot_dir.mkdir(parents=True, exist_ok=True)
            dom.wait_selector(automation, "[data-testid=new-project-button]", "home page loaded")
            with RemoteDesktopSession(env) as rd:
                install_focus_probe(automation)
                project_id, text_node_id = _verify_home_tab_and_menu_focus(automation, rd)
                _verify_focus_rings(automation, rd, temp_path / "focus-media", shot_dir, fake.base_url)
            ctx.capture_scene(automation, "a11y-focus-rings.png")
            dom.flush_pending(automation)
            automation.menu("文件", "退出 Kurobako")
            return project_id, text_node_id

        def run_restart(automation: harness.Automation, _window: int, _pid: int, state: tuple[str, str], _temp_path: Path, _env: dict[str, str]) -> None:
            project_id, text_node_id = state
            dom.wait_selector(automation, "[data-testid=project-list]", "project list after restart")
            dom.open_project(automation, project_id)
            dom.wait_selector(automation, ".ticket-canvas", "workspace after restart")
            dom.open_text_editor(automation, text_node_id)
            assert "焦点模态正文" in automation.eval("return document.querySelector('.text-editor-window .tiptap')?.innerText??'';")
            dom.close_text_editor(automation)
            ctx.capture_screenshot(automation)
            dom.flush_pending(automation)
            automation.menu("文件", "退出 Kurobako")

        harness.run_two_phase_suite(ctx, run_first, run_restart)
