"""域 8：系统减弱动态效果即时卸载与 Mutter 可信 Tab 双层焦点环像素契约"""

from __future__ import annotations

import json
from pathlib import Path
import re
import time
from typing import Any

from e2e import dom, harness
from e2e.fake_provider import FakeProviderServer
from e2e.media_fixtures import make_mp4, write_png
from e2e.remote_desktop import (
    BTN_LEFT,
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
    return project_id, node_id


def _verify_focus_rings(automation: harness.Automation, rd: RemoteDesktopSession, media_dir: Path, shot_dir: Path) -> None:
    dom.create_project(automation, "焦点环验收")
    provider_id = _ensure_minimax(automation)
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
    dom.wait_draft(automation, audio_id, lambda d: d["prompt"] == "焦点环音频一", "audio prompt one")
    _generate_version(automation, audio_id, 1, "audio one")
    dom.set_prompt(automation, "焦点环音频二")
    dom.wait_draft(automation, audio_id, lambda d: d["prompt"] == "焦点环音频二", "audio prompt two")
    audio_versions = _generate_version(automation, audio_id, 2, "audio two")
    dom.close_config(automation)

    dom.open_config(automation, version_image_id)
    dom.choose_model(automation, provider_id, "image-01")
    dom.set_prompt(automation, "焦点环图片一")
    dom.wait_draft(automation, version_image_id, lambda d: d["prompt"] == "焦点环图片一", "image prompt one")
    _generate_version(automation, version_image_id, 1, "image one")
    dom.set_prompt(automation, "焦点环图片二")
    dom.wait_draft(automation, version_image_id, lambda d: d["prompt"] == "焦点环图片二", "image prompt two")
    image_versions = _generate_version(automation, version_image_id, 2, "image two")
    dom.close_config(automation)

    # 真实指针悬停并点击不产生键盘焦点环，随后的可信 Tab 往返立即切换为 :focus-visible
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
        "focusVisible:el.matches(':focus-visible'),outline:getComputedStyle(el).outlineStyle};"
    )
    assert pointer_focus == {"active": True, "focusVisible": False, "outline": "none"}, (pointer_focus, clicked)

    tab_roundtrip(automation, rd, "[data-testid=zoom-fit]", "global dark focus")
    _assert_global_ring(_computed_style(automation, "[data-testid=zoom-fit]"), "global focus")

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
        harness.wait_for(automation, "const img=document.querySelector('.media-viewer-stage img');return !!img&&img.complete&&img.naturalWidth>0;", f"{key} viewer image")
        tab_roundtrip(automation, rd, "[data-testid=media-viewer-stage]", f"{key} stage")
        stage_elem = _computed_style(automation, "[data-testid=media-viewer-stage]")
        stage_after = _computed_style(automation, "[data-testid=media-viewer-stage]", "::after")
        assert stage_elem["outlineStyle"] == "none", (key, stage_elem)
        assert stage_after["opacity"] == "1" and "8, 9, 12" in stage_after["boxShadow"] and "244, 246, 250" in stage_after["boxShadow"], (key, stage_after)
        sample_stage_edge(automation, shot_dir / f"{key}-stage-focus.png", bright=bright)
        export_tool = ".viewer-stage-tools button[aria-label=另存为]"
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
    _assert_ring(_computed_style(automation, ".media-viewer-stage .volume-track"), "viewer volume track")
    dom.close_viewer(automation)

    _open_viewer_card(automation, version_image_id)
    dom.wait_selector(automation, "[data-testid=viewer-metadata-toggle]", "version image metadata tool")
    for sel, lbl in (("[data-testid=viewer-metadata-toggle]", "viewer stage metadata tool"), (".viewer-stage-tools button[aria-label=另存为]", "viewer stage export tool")):
        tab_roundtrip(automation, rd, sel, lbl)
        _assert_ring(_computed_style(automation, sel), lbl)
    dom.close_viewer(automation)

    dom.click(automation, f"[data-testid=version-trigger-{version_image_id}]")
    dom.wait_selector(automation, f"[data-testid=version-strip-{version_image_id}]", "image version strip")
    v1_id = image_versions[0]["id"]
    thumb = f'[data-version-id="{v1_id}"]'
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

    offenders = automation.eval(
        "return [...document.querySelectorAll('body *')].filter(el=>parseFloat(getComputedStyle(el).fontSize)<11)"
        ".map(el=>({tag:el.tagName,cls:el.className?.toString?.()??'',size:getComputedStyle(el).fontSize}));"
    )
    assert not offenders, offenders


def run(ctx: harness.SuiteContext) -> None:
    """运行域 8 桌面无头验收（减弱动态即时卸载 + 可信 Tab 双层焦点环像素对比）"""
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
