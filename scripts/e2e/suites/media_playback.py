"""域 3：媒体导入、PipeWire 真实播放、Wavesurfer、全局音量同步与跨平台查看器"""

from __future__ import annotations

import json
from pathlib import Path
import subprocess
import time
from typing import Any

from e2e import batch_export_flow, dom, media_fixtures
from e2e.harness import (
    CAP_TRUSTED_INPUT,
    Automation,
    SuiteContext,
    run_two_phase_suite,
    wait_for,
)


REQUIRED_CAPABILITIES: tuple[str, ...] = ()


def _run_ffmpeg(args: list[str], out: Path) -> Path:
    out.parent.mkdir(parents=True, exist_ok=True)
    subprocess.run(
        ["ffmpeg", "-y", "-nostdin", "-v", "error", *args, str(out)],
        check=True,
        stdin=subprocess.DEVNULL,
        capture_output=True,
    )
    return out


def _make_fixtures(media_dir: Path) -> dict[str, Any]:
    images = {
        "primary": (media_fixtures.write_png(media_dir / "primary.png", 7, 3, (213, 103, 72)), 7, 3),
    }
    video = _run_ffmpeg(
        ["-f", "lavfi", "-i", "testsrc2=size=160x90:rate=10", "-t", "10", "-c:v", "libx264", "-movflags", "+faststart"],
        media_dir / "sample.mp4",
    )
    audio = _run_ffmpeg(
        ["-f", "lavfi", "-i", "sine=frequency=440:sample_rate=8000", "-t", "10", "-ac", "1", "-c:a", "pcm_s16le"],
        media_dir / "sample.wav",
    )
    return {"images": images, "video": video, "audio": audio}


def _wait_image(automation: Automation, node_id: str, width: int, height: int) -> None:
    wait_for(
        automation,
        f"const n=document.querySelector('[data-id=\"{node_id}\"]'),p=n?.querySelector('.image-preview'),"
        f"img=p?.querySelector('img');return !!img&&img.complete&&img.naturalWidth==={width}&&"
        f"img.naturalHeight==={height}&&p.dataset.mediaWidth==='{width}'&&p.dataset.mediaHeight==='{height}'&&"
        "img.src.startsWith('http://127.0.0.1:');",
        f"image {node_id}",
    )
    layout = automation.eval(
        f"const p=document.querySelector('[data-id=\"{node_id}\"] .image-preview'),"
        "img=p.querySelector('img'),b=p.getBoundingClientRect(),u=new URL(img.src),"
        "z=Number(document.querySelector('[data-testid=workspace]')?.dataset.viewportZoom||1);"
        "return {natural:img.naturalWidth/img.naturalHeight,layout:b.width/b.height,"
        "width:b.width/z,host:u.hostname,token:u.searchParams.get('token'),complete:img.complete};"
    )
    assert layout["host"] == "127.0.0.1" and layout["token"] and layout["complete"], layout
    assert abs(layout["width"] - 224) < 0.5, layout
    assert abs(layout["natural"] - layout["layout"]) < 0.02, layout
    assert abs(layout["natural"] - width / height) < 0.001, layout


def _import_via_toolbar(automation: Automation, path: Path, expected_count: int) -> str:
    dom.install_native_responses(automation, {"MediaFiles.ChooseMedia": str(path)})
    before = set(dom.node_ids(automation))
    dom.click(automation, "[data-testid=toolbar-import]")
    wait_for(automation, f"return document.querySelectorAll('.react-flow__node').length==={expected_count};", "toolbar import")
    return next(nid for nid in dom.node_ids(automation) if nid not in before)


def _wait_media_ready(automation: Automation, node_id: str, tag: str, label: str) -> None:
    wait_for(
        automation,
        f"const m=document.querySelector('[data-id=\"{node_id}\"] {tag}');return m&&Boolean(m.getAttribute('src'))&&m.readyState>=1;",
        label,
    )


def _open_node_viewer(automation: Automation, node_id: str) -> None:
    sel = f'[data-id="{node_id}"] .node-main-card'
    pt = automation.eval(
        f"const r=document.querySelector({json.dumps(sel)}).getBoundingClientRect();return [r.left+r.width*0.82,r.top+r.height*0.18];"
    )
    dom.double_click(automation, sel, point=(pt[0], pt[1]), guard=sel)
    dom.open_viewer(automation)


def _deselect(automation: Automation) -> None:
    automation.eval(
        "const p=document.querySelector('.react-flow__pane'),b=p.getBoundingClientRect();"
        "p.setPointerCapture=()=>{};p.releasePointerCapture=()=>{};"
        "const e={bubbles:true,cancelable:true,button:0,view:window,pointerId:1,pointerType:'mouse',isPrimary:true,clientX:b.left+12,clientY:b.top+12};"
        "p.dispatchEvent(new PointerEvent('pointerdown',e));p.dispatchEvent(new PointerEvent('pointerup',e));"
        "p.dispatchEvent(new MouseEvent('click',e));return true;"
    )
    wait_for(automation, "return document.querySelectorAll('.react-flow__node.selected').length===0;", "empty selection")


def _click_slider_at(automation: Automation, selector: str, fraction: float) -> None:
    automation.eval(
        f"const el=document.querySelector({json.dumps(selector)});if(!el)throw new Error('missing '+{json.dumps(selector)});"
        f"const r=el.getBoundingClientRect(),x=r.left+r.width*{fraction},y=r.top+r.height/2;"
        "const b={bubbles:true,cancelable:true,view:window,button:0,pointerId:1,pointerType:'mouse',isPrimary:true};"
        "el.dispatchEvent(new PointerEvent('pointerdown',{...b,buttons:1,clientX:x,clientY:y}));"
        "await new Promise(res=>requestAnimationFrame(res));"
        "el.dispatchEvent(new PointerEvent('pointerup',{...b,buttons:0,clientX:x,clientY:y}));return true;"
    )


def _select_box(automation: Automation, selected_ids: list[str]) -> None:
    bounds = automation.eval(
        f"const rects={json.dumps(selected_ids)}.map(id=>document.querySelector('[data-id=\"'+id+'\"]').getBoundingClientRect());"
        "return {left:Math.min(...rects.map(r=>r.left))-18,top:Math.min(...rects.map(r=>r.top))-18,"
        "right:Math.max(...rects.map(r=>r.right))+18,bottom:Math.max(...rects.map(r=>r.bottom))+18};"
    )
    automation.eval(
        "const p=document.querySelector('.react-flow__pane');p.setPointerCapture=()=>{};p.releasePointerCapture=()=>{};"
        "const b={bubbles:true,cancelable:true,view:window,button:0,pointerId:1,pointerType:'mouse',isPrimary:true};"
        f"p.dispatchEvent(new PointerEvent('pointerdown',{{...b,buttons:1,clientX:{bounds['left']},clientY:{bounds['top']}}}));"
        f"p.dispatchEvent(new PointerEvent('pointermove',{{...b,buttons:1,clientX:{(bounds['left'] + bounds['right']) / 2},clientY:{(bounds['top'] + bounds['bottom']) / 2}}}));"
        "await new Promise(res=>requestAnimationFrame(res));"
        f"p.dispatchEvent(new PointerEvent('pointermove',{{...b,buttons:1,clientX:{bounds['right']},clientY:{bounds['bottom']}}}));"
        "await new Promise(res=>requestAnimationFrame(res));"
        f"p.dispatchEvent(new PointerEvent('pointerup',{{...b,buttons:0,clientX:{bounds['right']},clientY:{bounds['bottom']}}}));"
        f"p.dispatchEvent(new MouseEvent('click',{{...b,clientX:{bounds['right']},clientY:{bounds['bottom']}}}));return true;"
    )


def _verify_image_import(automation: Automation, fixtures: dict[str, Any], media_dir: Path) -> str:
    primary_path, pw, ph = fixtures["images"]["primary"]
    image_node = dom.add_node(automation, "image")
    asset_id = dom.import_node_media(automation, image_node, primary_path)
    _wait_image(automation, image_node, pw, ph)
    detail = dom.get_node(automation, image_node)
    assert detail["current_asset_id"] == asset_id and detail["media"]["name"] == "primary.png", detail

    export_path = media_dir / "exported-primary.png"
    dom.install_native_responses(automation, {"MediaFiles.ChooseExportPath": str(export_path)})
    dom.node_context(automation, image_node, "node-context-export")
    media_fixtures.wait_export_bytes(export_path, primary_path)

    _open_node_viewer(automation, image_node)
    wait_for(
        automation,
        f"const img=document.querySelector('[data-testid=media-viewer] img');return !!img&&img.complete&&img.naturalWidth==={pw};",
        "image viewer open",
    )
    dom.close_viewer(automation)
    return image_node


def _verify_playback_preemption_and_offscreen(
    ctx: SuiteContext, automation: Automation, fixtures: dict[str, Any]
) -> tuple[str, str]:
    audio_id = _import_via_toolbar(automation, fixtures["audio"], 2)
    _wait_media_ready(automation, audio_id, "audio", "audio ready")
    video_id = _import_via_toolbar(automation, fixtures["video"], 3)
    _wait_media_ready(automation, video_id, "video", "video ready")

    # 真实视频播放与进度跳转
    automation.eval(f"document.querySelector('[data-id=\"{video_id}\"] video').muted=true;return true;")
    dom.click(automation, f"[data-testid=video-play-{video_id}]")
    wait_for(automation, f"const v=document.querySelector('[data-id=\"{video_id}\"] video');return !v.paused&&v.currentTime>0;", "video play")
    dom.wait_selector(automation, f"[data-testid=video-scrubber-{video_id}]", "video scrubber visible")
    _click_slider_at(automation, f'[data-testid="video-scrubber-{video_id}"] .media-scrubber-control', 0.35)
    wait_for(automation, f"const v=document.querySelector('[data-id=\"{video_id}\"] video');return !v.seeking&&Math.abs(v.currentTime-3.5)<0.5;", "video click seek")
    dom.click(automation, f"[data-testid=video-play-{video_id}]")
    wait_for(automation, f"return document.querySelector('[data-id=\"{video_id}\"] video').paused;", "video pause")

    # 单活跃互斥：音频播放抢占视频，打开查看器暂停画布音频
    # webkit2gtk4.1-2.54.5 / gstreamer1-1.28.10 下已播放并暂停过的 <video> 置 loop=true 再播后调用 pause() 会永久死锁主线程；
    # 夹具视频长 10s，改置 currentTime=0 避免循环触发该宿主缺陷
    automation.eval(
        f"window.__players=[document.querySelector('[data-id=\"{audio_id}\"] audio'),document.querySelector('[data-id=\"{video_id}\"] video')];"
        "window.__players[0].loop=true;window.__players[1].currentTime=0;window.__players[1].muted=true;return true;"
    )
    _deselect(automation)
    dom.click(automation, f"[data-testid=video-play-{video_id}]")
    wait_for(automation, "return !window.__players[1].paused&&window.__players[1].currentTime>0;", "video before audio takeover")
    dom.click(automation, f"[data-testid=audio-play-{audio_id}]")
    wait_for(automation, "return window.__players[1].paused&&!window.__players[0].paused&&window.__players[0].currentTime>0;", "audio pauses video")
    ctx.capture_scene(automation, "kurobako-scene-03-audio-playing.png")

    _open_node_viewer(automation, video_id)
    wait_for(automation, "return window.__players[0].paused;", "viewer pauses canvas audio")
    dom.close_viewer(automation)
    automation.eval("document.activeElement?.blur?.();window.__players.forEach(p=>{p.loop=false;});return true;")

    # 离开视口释放媒体流，回到视口自动恢复
    automation.eval("document.querySelector('.react-flow__pane').dispatchEvent(new WheelEvent('wheel',{deltaX:10000,deltaY:10000,bubbles:true,cancelable:true}));return true;")
    wait_for(automation, "return window.__players.every(p=>!p.getAttribute('src')&&p.readyState===0&&p.paused);", "offscreen release")
    automation.eval("document.querySelector('.react-flow__pane').dispatchEvent(new WheelEvent('wheel',{deltaX:-10000,deltaY:-10000,bubbles:true,cancelable:true}));return true;")
    wait_for(automation, "return window.__players.every(p=>Boolean(p.getAttribute('src'))&&p.readyState>=1);", "offscreen restore")
    return audio_id, video_id


def _verify_viewer_specs_native_menu(ctx: SuiteContext, automation: Automation, env: dict[str, str]) -> None:
    """真实指针验证查看器只读规格文本的原生菜单放行、未命中字符拦截与选区保持"""
    if not ctx.has_capability(CAP_TRUSTED_INPUT):
        ctx.record_skip(
            "viewer_specs_native_menu",
            CAP_TRUSTED_INPUT,
            "requires Linux RemoteDesktop for native WebKitGTK context menu",
        )
        return
    from e2e.remote_desktop import (
        BTN_RIGHT,
        RemoteDesktopSession,
        assert_native_popup_dismissed,
        clear_pointer_log,
        trusted_events,
        wait_pointer_event,
    )

    geometry = automation.eval(
        "const sp=document.querySelector('[data-testid=viewer-specs]');"
        "const tx=[...sp.childNodes].find(n=>n.nodeType===Node.TEXT_NODE&&(n.textContent??'').trim().length>=14);"
        "if(!tx)throw new Error('missing viewer specs text node');"
        "const range=document.createRange();range.setStart(tx,0);range.setEnd(tx,8);"
        "const sel=window.getSelection();sel.removeAllRanges();sel.addRange(range);"
        "const rect=range.getClientRects()[0];if(!rect)throw new Error('missing selection rect');"
        "const len=(tx.textContent??'').length;let outside=null;"
        "for(let i=8;i<len;i++){const far=document.createRange();far.setStart(tx,i);far.setEnd(tx,Math.min(i+3,len));"
        "const b=far.getClientRects()[0];if(!b||b.left-rect.right<20)continue;"
        "const x=b.left+b.width/2,y=b.top+b.height/2,hit=document.elementFromPoint(x,y);"
        "if(hit&&hit.closest('[data-testid=viewer-specs]')){outside={x,y,gap:b.left-rect.right};break;}}"
        "if(!outside)throw new Error('missing range outside selection');"
        "return {text:sel.toString(),x:rect.left+rect.width/2,y:rect.top+rect.height/2,outside};"
    )
    assert geometry["text"] and geometry["outside"]["gap"] >= 20, geometry
    selected_point = (float(geometry["x"]), float(geometry["y"]))
    outside_point = (float(geometry["outside"]["x"]), float(geometry["outside"]["y"]))
    safe = automation.eval(
        "const r=document.querySelector('[data-testid=media-viewer-stage]').getBoundingClientRect();"
        "return {x:r.left+r.width/2,y:r.top+r.height*0.3};"
    )
    safe_point = (float(safe["x"]), float(safe["y"]))

    with RemoteDesktopSession(env) as rd:
        # 选区内右键保留原生菜单与选区，pointerup 由原生 popup grab 消费
        clear_pointer_log(automation)
        rd.click_point(automation, selected_point[0], selected_point[1], button=BTN_RIGHT)
        events = wait_pointer_event(automation, "contextmenu", "viewer specs selected contextmenu", button=2, point=selected_point)
        assert trusted_events(events, "contextmenu", 2, prevented=False, point=selected_point), events
        assert not trusted_events(events, "pointerup", 2), events
        assert not automation.eval(
            "return !!document.querySelector('[data-testid=viewer-stage-menu]')||!!document.querySelector('.ui-menu-popup');"
        )
        preserved = automation.eval(
            "const sel=window.getSelection();if(!sel||sel.rangeCount===0)return null;"
            "const range=sel.getRangeAt(0);return {text:sel.toString(),start:range.startOffset,end:range.endOffset};"
        )
        assert preserved == {"text": geometry["text"], "start": 0, "end": 8}, preserved
        assert_native_popup_dismissed(rd, automation, safe_point)

        # 同一规格文本内未命中选区的字符不放行原生菜单
        automation.eval(
            "const sp=document.querySelector('[data-testid=viewer-specs]');"
            "const tx=[...sp.childNodes].find(n=>n.nodeType===Node.TEXT_NODE&&(n.textContent??'').trim().length>=14);"
            "const range=document.createRange();range.setStart(tx,0);range.setEnd(tx,8);"
            "const sel=window.getSelection();sel.removeAllRanges();sel.addRange(range);return true;"
        )
        clear_pointer_log(automation)
        rd.click_point(automation, outside_point[0], outside_point[1], button=BTN_RIGHT)
        events = wait_pointer_event(automation, "pointerup", "viewer specs outside selection pointerup", button=2, point=outside_point)
        assert trusted_events(events, "contextmenu", 2, prevented=True, point=outside_point), events
        assert trusted_events(events, "pointerup", 2, point=outside_point), events
        assert not automation.eval("return !!document.querySelector('[data-testid=viewer-stage-menu]');")
        automation.eval("window.getSelection().removeAllRanges();return true;")


def _verify_viewers_and_wavesurfer(
    ctx: SuiteContext, automation: Automation, audio_id: str, video_id: str, env: dict[str, str]
) -> None:
    # 视频查看器：规格文本原生菜单 + 播放/跳转 + 离屏保持活动流
    _open_node_viewer(automation, video_id)
    specs = dom.text_of(automation, "[data-testid=media-viewer] [data-testid=viewer-specs]")
    assert "160×90" in specs and "10 fps" in specs and "0:10" in specs, specs
    _verify_viewer_specs_native_menu(ctx, automation, env)

    # assert_native_popup_dismissed 二次左键落在 <video> 上会触发 playback.toggle()，先复位再测按钮播/停
    automation.eval(
        "const v=document.querySelector('[data-testid=media-viewer] video');"
        "v.muted=true;v.pause();v.currentTime=0;return true;"
    )
    wait_for(
        automation,
        "const v=document.querySelector('[data-testid=media-viewer] video');"
        "return !!v&&v.readyState>=1&&v.paused&&!v.seeking;",
        "viewer video ready and paused before play",
    )
    dom.real_click(automation, "[data-testid=viewer-video-play]")
    wait_for(automation, "const v=document.querySelector('[data-testid=media-viewer] video');return !v.paused&&v.currentTime>0;", "viewer video play")
    _click_slider_at(automation, "[data-testid=viewer-video-scrubber] .media-scrubber-control", 0.4)
    wait_for(automation, "const v=document.querySelector('[data-testid=media-viewer] video');return !v.seeking&&Math.abs(v.currentTime-4)<0.5;", "viewer video seek")
    dom.click(automation, "[data-testid=viewer-video-play]")
    wait_for(automation, "return document.querySelector('[data-testid=media-viewer] video').paused;", "viewer video pause")
    ctx.capture_scene(automation, "kurobako-scene-08-video-viewer.png")

    automation.eval(
        f"const v=document.querySelector('[data-id=\"{video_id}\"] video');window.__offscreenEmptied=0;"
        "v.addEventListener('emptied',()=>{window.__offscreenEmptied+=1;});"
        "document.querySelector('.react-flow__pane').dispatchEvent(new WheelEvent('wheel',{deltaX:10000,deltaY:10000,bubbles:true,cancelable:true}));return true;"
    )
    wait_for(automation, f"return document.querySelector('[data-id=\"{video_id}\"]').getBoundingClientRect().right<0;", "video offscreen")
    time.sleep(0.25)  # allow-sleep: negative assertion verifying offscreen video retains active src
    assert automation.eval(
        f"return [document.querySelector('[data-testid=media-viewer] video'),document.querySelector('[data-id=\"{video_id}\"] video')]"
        ".every(p=>Boolean(p.getAttribute('src'))&&p.readyState>=1)&&window.__offscreenEmptied===0;"
    ), "viewer must retain active stream when node moves offscreen"
    dom.close_viewer(automation)
    automation.eval("document.querySelector('.react-flow__pane').dispatchEvent(new WheelEvent('wheel',{deltaX:-10000,deltaY:-10000,bubbles:true,cancelable:true}));return true;")
    wait_for(automation, f"return Boolean(document.querySelector('[data-id=\"{video_id}\"] video')?.getAttribute('src'));", "video back in viewport")

    # 音频查看器：Wavesurfer 就绪、进度跳转与同步音量
    dom.click(automation, "[data-testid=zoom-fit]")
    dom.wait_viewport_stable(automation, "zoom-fit before opening audio viewer")
    _open_node_viewer(automation, audio_id)
    dom.wait_selector(automation, "[data-testid=viewer-audio-waveform][data-ready=true]", "viewer waveform ready")
    _click_slider_at(automation, "[data-testid=media-viewer-waveform]", 0.5)
    wait_for(automation, "return Math.abs(document.querySelector('[data-testid=media-viewer] audio').currentTime-5)<0.6;", "viewer waveform seek")
    ctx.capture_scene(automation, "kurobako-scene-06-media-viewer.png")
    dom.close_viewer(automation)


def _run_first(
    ctx: SuiteContext, automation: Automation, _window: int, pid: int, temp_path: Path, env: dict[str, str]
) -> dict[str, Any]:
    media_dir = temp_path / "media"
    fixtures = _make_fixtures(media_dir)
    project = dom.create_project(automation, "Media Playback")

    image_node = _verify_image_import(automation, fixtures, media_dir)
    audio_id, video_id = _verify_playback_preemption_and_offscreen(ctx, automation, fixtures)
    _verify_viewers_and_wavesurfer(ctx, automation, audio_id, video_id, env)

    # 1 次全局音量同步真实 <audio>/<video>.volume 并设 70% 验证跨重启持久化
    dom.back_to_projects(automation)
    wait_for(automation, "[...document.querySelectorAll('video,audio')].every(p=>!p.getAttribute('src')&&p.paused);", "project close releases streams")
    dom.open_project(automation, project)
    wait_for(
        automation,
        f"return document.querySelectorAll('.react-flow__node').length===3&&Boolean(document.querySelector('[data-id=\"{video_id}\"] video')?.getAttribute('src'));",
        "project reopen restores",
    )
    dom.real_click(automation, "[data-testid=hud-volume-mute]")
    dom.wait_settled(automation, "[data-testid=hud-volume-popover]", "open hud volume")
    dom.real_click(automation, "[data-testid=hud-volume-mute]")
    dom.drag_slider(automation, "[data-testid=hud-volume-slider]", 0.5, 0.7)
    wait_for(
        automation,
        f"const a=document.querySelector('[data-id=\"{audio_id}\"] audio'),v=document.querySelector('[data-id=\"{video_id}\"] video');"
        "return document.querySelector('[data-testid=hud-volume-value]')?.textContent.trim()==='70%'"
        "&&Math.abs(a.volume-0.49)<0.01&&Math.abs(v.volume-0.49)<0.01;",
        "persist 70% and sync media volume",
    )
    dom.flush_pending(automation)

    batch_export_flow.verify_batch_export_flow(
        automation, pid, temp_path, fixtures, deselect=_deselect, select_box=_select_box
    )
    dom.flush_pending(automation)
    automation.menu("文件", "退出 Kurobako")
    return {
        "project": project,
        "image_node": image_node,
        "video_id": video_id,
        "primary_bytes": fixtures["images"]["primary"][0].read_bytes(),
        "media_dir": str(media_dir),
    }


def _run_restart(
    ctx: SuiteContext, automation: Automation, _window: int, _pid: int, state: dict[str, Any], _temp_path: Path, _env: dict[str, str]
) -> None:
    project, image_node = state["project"], state["image_node"]
    dom.open_project(automation, project)
    wait_for(
        automation,
        "return document.querySelectorAll('.react-flow__node').length===3&&[...document.querySelectorAll('video,audio')].every(p=>Boolean(p.getAttribute('src'))&&p.readyState>=1);",
        "restored players",
    )
    vol = automation.eval(
        "const players=[...document.querySelectorAll('video,audio')],s=document.querySelector('[data-testid=hud-volume-slider] input[type=\"range\"]');"
        "return {sn:s?.getAttribute('aria-valuenow'),ro:document.querySelector('[data-testid=hud-volume-value]')?.textContent.trim(),"
        "vols:players.map(p=>p.volume),mutes:players.map(p=>p.muted)};"
    )
    assert vol["sn"] == "70" and vol["ro"] == "70%" and all(abs(v - 0.49) < 0.01 for v in vol["vols"]) and not any(vol["mutes"]), vol
    _wait_image(automation, image_node, 7, 3)

    reopened_export = Path(state["media_dir"]) / "reopened-export.png"
    dom.install_native_responses(automation, {"MediaFiles.ChooseExportPath": str(reopened_export)})
    dom.node_context(automation, image_node, "node-context-export")
    media_fixtures.wait_export_bytes(reopened_export, state["primary_bytes"])
    ctx.capture_screenshot(automation)
    dom.flush_pending(automation)
    automation.menu("文件", "退出 Kurobako")


def run(ctx: SuiteContext) -> None:
    run_two_phase_suite(
        ctx,
        lambda a, w, p, tp, env: _run_first(ctx, a, w, p, tp, env),
        lambda a, w, p, st, tp, env: _run_restart(ctx, a, w, p, st, tp, env),
    )
