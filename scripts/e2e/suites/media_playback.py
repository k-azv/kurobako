"""域 3：媒体导入、PipeWire 真实播放、Wavesurfer、全局音量同步与查看器舞台菜单"""

from __future__ import annotations

import json
from pathlib import Path
import re
import subprocess
import time
from typing import Any

from e2e import batch_export_flow, db, dom, media_fixtures, providers
from e2e.harness import (
    CAP_TRUSTED_INPUT,
    Automation,
    SuiteContext,
    isolated_desktop,
    launch_and_run,
    run_two_phase_suite,
    wait_for,
)


REQUIRED_CAPABILITIES: tuple[str, ...] = (CAP_TRUSTED_INPUT,)
from e2e.remote_desktop import (
    BTN_RIGHT,
    RemoteDesktopSession,
    assert_native_popup_dismissed,
    clear_pointer_log,
    trusted_events,
    wait_pointer_event,
)


def _run_ffmpeg(args: list[str], out: Path) -> Path:
    out.parent.mkdir(parents=True, exist_ok=True)
    subprocess.run(["ffmpeg", "-y", "-nostdin", "-v", "error", *args, str(out)], check=True, stdin=subprocess.DEVNULL, capture_output=True)
    return out


def _make_fixtures(media_dir: Path) -> dict[str, Any]:
    images = {
        "primary": (media_fixtures.write_png(media_dir / "primary.png", 7, 3, (213, 103, 72)), 7, 3),
        "replacement": (media_fixtures.write_png(media_dir / "replacement.png", 3, 5, (62, 123, 156)), 3, 5),
        "dragged": (media_fixtures.write_png(media_dir / "dragged.png", 5, 2, (92, 145, 91)), 5, 2),
        "pasted": (media_fixtures.write_png(media_dir / "pasted.png", 4, 4, (168, 116, 63)), 4, 4),
        "v2": (media_fixtures.write_png(media_dir / "viewer-v2.png", 9, 5, (58, 122, 174)), 9, 5),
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


def _dispatch_uri_drop(automation: Automation, path: Path, target_selector: str) -> None:
    automation.eval(
        f"const t=document.querySelector({json.dumps(target_selector)});if(!t)throw new Error('missing target');"
        "const b=t.getBoundingClientRect();"
        f"const data={{types:['text/uri-list'],files:[],items:[],dropEffect:'copy',getData:k=>k==='text/uri-list'?{json.dumps(path.resolve().as_uri())}:''}};"
        "const ev=new Event('drop',{bubbles:true,cancelable:true});"
        "Object.defineProperties(ev,{clientX:{value:b.left+b.width/2},clientY:{value:b.top+b.height/2},dataTransfer:{value:data}});"
        "t.dispatchEvent(ev);return true;"
    )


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
    pt = automation.eval(f"const r=document.querySelector({json.dumps(sel)}).getBoundingClientRect();return [r.left+r.width*0.82,r.top+r.height*0.18];")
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


def _delete_selected_node(automation: Automation, node_id: str, expected_count: int) -> None:
    _deselect(automation)
    dom.click(automation, f'[data-id="{node_id}"]')
    wait_for(automation, f"return document.querySelector('[data-id=\"{node_id}\"]')?.classList.contains('selected');", "select node")
    dom.canvas_key(automation, "Delete")
    wait_for(automation, f"return document.querySelectorAll('.react-flow__node').length==={expected_count};", "delete node")


def _click_slider_at(automation: Automation, selector: str, fraction: float) -> None:
    automation.eval(
        f"const el=document.querySelector({json.dumps(selector)});if(!el)throw new Error('missing '+{json.dumps(selector)});"
        f"const r=el.getBoundingClientRect(),x=r.left+r.width*{fraction},y=r.top+r.height/2;"
        "const b={bubbles:true,cancelable:true,view:window,button:0,pointerId:1,pointerType:'mouse',isPrimary:true};"
        "el.dispatchEvent(new PointerEvent('pointerdown',{...b,buttons:1,clientX:x,clientY:y}));"
        "await new Promise(res=>requestAnimationFrame(res));"
        "el.dispatchEvent(new PointerEvent('pointerup',{...b,buttons:0,clientX:x,clientY:y}));return true;"
    )


def _hit_wheel(automation: Automation, selector: str, delta_y: int) -> None:
    automation.eval(
        f"const el=document.querySelector({json.dumps(selector)});if(!el)throw new Error('missing '+{json.dumps(selector)});"
        "const r=el.getBoundingClientRect(),x=r.left+r.width/2,y=r.top+r.height/2,hit=document.elementFromPoint(x,y);"
        f"if(!hit||!hit.closest({json.dumps(selector)}))throw new Error('wheel obscured');"
        f"hit.dispatchEvent(new WheelEvent('wheel',{{deltaY:{delta_y},clientX:x,clientY:y,bubbles:true,cancelable:true}}));return true;"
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


def _install_deferred_export(automation: Automation) -> None:
    automation.eval(
        f"(()=>{{const h={dom.MYGO_BRIDGE_JS};"
        "if(!window.__e2eExport){const orig=h.postMessage.bind(h);"
        "window.__e2eExport={handler:h,orig,pending:null,count:0};"
        "h.postMessage=(msg)=>{const p=JSON.parse(msg.slice(msg.indexOf('{')));"
        "if(p.m==='MediaFiles.ChooseExportPath'){window.__e2eExport.count+=1;window.__e2eExport.pending=p;return;}"
        "return orig(msg);};}window.__e2eExport.pending=null;window.__e2eExport.count=0;return true;})()"
    )


def _resolve_deferred_export(automation: Automation, target: str | Path) -> None:
    automation.eval(
        "const p=window.__e2eExport?.pending;if(!p)throw new Error('missing pending export');"
        f"window.__e2eExport.pending=null;window.__mygo.receive([{{t:'reply',k:p.k,id:p.id,ok:true,v:{json.dumps(str(target))}}}]);return true;"
    )


def _uninstall_deferred_export(automation: Automation) -> None:
    automation.eval(
        "if(window.__e2eExport){window.__e2eExport.handler.postMessage=window.__e2eExport.orig;delete window.__e2eExport;}return true;"
    )


def _verify_image_flow(automation: Automation, project: str, fixtures: dict[str, Any], media_dir: Path) -> str:
    images = fixtures["images"]
    primary_path, pw, ph = images["primary"]
    rep_path, rw, rh = images["replacement"]
    drag_path, dw, dh = images["dragged"]
    paste_path, paw, pah = images["pasted"]

    image_node = dom.add_node(automation, "image")
    asset_id = dom.import_node_media(automation, image_node, primary_path)
    _wait_image(automation, image_node, pw, ph)
    detail = dom.get_node(automation, image_node)
    assert detail["current_asset_id"] == asset_id and detail["media"]["name"] == "primary.png", detail
    assert detail["media"]["width"] == pw and detail["media"]["height"] == ph, detail

    dom.import_node_media(automation, image_node, rep_path)
    _wait_image(automation, image_node, rw, rh)
    dom.flush_pending(automation)
    dom.canvas_key(automation, "z", control=True)
    _wait_image(automation, image_node, pw, ph)

    before_assets = len(dom.mygo_call(automation, "Assets.ListProjectAssets", project))
    dom.dispatch_file_event(automation, drag_path, f'[data-id="{image_node}"]')
    wait_for(automation, "return document.querySelector('.canvas-error')?.textContent.includes('请拖入兼容类型的空节点');", "reject drop on filled node")
    _wait_image(automation, image_node, pw, ph)
    assert dom.count(automation, ".react-flow__node") == 1
    assert len(dom.mygo_call(automation, "Assets.ListProjectAssets", project)) == before_assets

    empty_node = dom.add_node(automation, "image")
    # 创建节点弹出层退场动画期间 .ui-popover 仍命中 hasBlockingOverlay()，须等卸载后再派发拖放
    dom.wait_selector(automation, "[data-testid=add-image]", "create popover closed before local drop", absent=True)
    dom.dispatch_file_event(automation, drag_path, f'[data-id="{empty_node}"]')
    _wait_image(automation, empty_node, dw, dh)
    dom.canvas_key(automation, "z", control=True)
    wait_for(automation, f"return document.querySelectorAll('.react-flow__node').length===2&&!document.querySelector('[data-id=\"{empty_node}\"] .image-preview');", "undo local drop restores empty node")
    dom.canvas_key(automation, "z", control=True)
    wait_for(automation, "return document.querySelectorAll('.react-flow__node').length===1;", "undo local drop removes empty node")

    uri_node = dom.add_node(automation, "image")
    dom.wait_selector(automation, "[data-testid=add-image]", "create popover closed before uri drop", absent=True)
    _dispatch_uri_drop(automation, drag_path, f'[data-id="{uri_node}"]')
    _wait_image(automation, uri_node, dw, dh)
    dom.canvas_key(automation, "z", control=True)
    wait_for(automation, f"return document.querySelectorAll('.react-flow__node').length===2&&!document.querySelector('[data-id=\"{uri_node}\"] .image-preview');", "undo uri drop restores empty node")
    dom.canvas_key(automation, "z", control=True)
    wait_for(automation, "return document.querySelectorAll('.react-flow__node').length===1;", "undo uri drop removes empty node")

    _dispatch_uri_drop(automation, drag_path, ".react-flow__pane")
    wait_for(automation, "return document.querySelectorAll('.react-flow__node').length===2;", "uri pane drop create")
    uri_created = next(nid for nid in dom.node_ids(automation) if nid != image_node)
    _wait_image(automation, uri_created, dw, dh)
    dom.canvas_key(automation, "z", control=True)
    wait_for(automation, "return document.querySelectorAll('.react-flow__node').length===1;", "undo uri pane drop")

    before_drag = set(dom.node_ids(automation))
    dom.dispatch_file_event(automation, drag_path, ".react-flow__pane")
    wait_for(automation, "return document.querySelectorAll('.react-flow__node').length===2;", "pane drop create")
    _wait_image(automation, next(nid for nid in dom.node_ids(automation) if nid not in before_drag), dw, dh)

    _deselect(automation)
    before_paste = set(dom.node_ids(automation))
    dom.dispatch_file_event(automation, paste_path, ".ticket-canvas", paste=True)
    wait_for(automation, "return document.querySelectorAll('.react-flow__node').length===3;", "paste create")
    _wait_image(automation, next(nid for nid in dom.node_ids(automation) if nid not in before_paste), paw, pah)

    export_path = media_dir / "exported-primary.png"
    dom.install_native_responses(automation, {"MediaFiles.ChooseExportPath": str(export_path)})
    dom.node_context(automation, image_node, "node-context-export")
    media_fixtures.wait_export_bytes(export_path, primary_path)

    dom.flush_pending(automation)
    for _ in range(2):
        dom.canvas_key(automation, "z", control=True)
    wait_for(automation, "return document.querySelectorAll('.react-flow__node').length===1;", "undo paste and drag")
    _wait_image(automation, image_node, pw, ph)

    _open_node_viewer(automation, image_node)
    wait_for(automation, f"const img=document.querySelector('[data-testid=media-viewer] img');return !!img&&img.complete&&img.naturalWidth==={pw};", "image viewer open")
    dom.close_viewer(automation)
    return image_node


def _assert_audio_card_geometry(automation: Automation, audio_id: str, *, playing: bool) -> dict[str, float]:
    geom = automation.eval(
        f"const n=document.querySelector('[data-id=\"{audio_id}\"]'),c=n.querySelector('.audio-node-card'),"
        "rh=n.querySelector('.react-flow__handle-right').getBoundingClientRect(),"
        "lh=n.querySelector('.react-flow__handle-left').getBoundingClientRect(),nb=n.getBoundingClientRect();"
        "return {width:parseFloat(getComputedStyle(c).width),height:parseFloat(getComputedStyle(c).height),"
        "rightOffset:rh.top+rh.height/2-nb.top,leftOffset:lh.top+lh.height/2-nb.top,nodeHeight:nb.height};"
    )
    assert abs(geom["width"] - 224) < 1, geom
    assert (86 < geom["height"] < 90) if playing else (abs(geom["height"] - 64) < 1), geom
    assert abs(geom["rightOffset"] - geom["nodeHeight"] / 2) < 1, geom
    assert abs(geom["leftOffset"] - geom["nodeHeight"] / 2) < 1, geom
    assert abs(geom["rightOffset"] - geom["leftOffset"]) < 0.5, geom
    return geom


def _verify_canvas_playback_and_hud_volume(
    ctx: SuiteContext, automation: Automation, fixtures: dict[str, Any], media_dir: Path
) -> tuple[str, str]:
    audio_id = _import_via_toolbar(automation, fixtures["audio"], 2)
    _wait_media_ready(automation, audio_id, "audio", "audio ready")
    video_id = _import_via_toolbar(automation, fixtures["video"], 3)
    _wait_media_ready(automation, video_id, "video", "video ready")

    vol = automation.eval(
        f"const a=document.querySelector('[data-id=\"{audio_id}\"] audio'),v=document.querySelector('[data-id=\"{video_id}\"] video'),"
        "s=document.querySelector('[data-testid=hud-volume-slider] input[type=\"range\"]'),"
        "val=document.querySelector('[data-testid=hud-volume-value]');"
        "return {av:a?.volume,am:a?.muted,vv:v?.volume,vm:v?.muted,sn:s?.getAttribute('aria-valuenow'),"
        "ro:val?.textContent.trim(),nv:document.querySelectorAll('.canvas-node .volume-control').length};"
    )
    assert abs(vol["av"] - 0.25) < 0.001 and abs(vol["vv"] - 0.25) < 0.001, vol
    assert not vol["am"] and not vol["vm"] and vol["sn"] == "50" and vol["ro"] == "50%" and vol["nv"] == 0, vol

    ratio = automation.eval(f"const b=document.querySelector('[data-id=\"{video_id}\"] video').getBoundingClientRect();return {{w:b.width,h:b.height}};")
    assert abs(ratio["w"] - 224) < 0.5 and abs(ratio["w"] / ratio["h"] - 16 / 9) < 0.02, ratio

    for paste in (False, True):
        before = set(dom.node_ids(automation))
        dom.dispatch_file_event(automation, fixtures["video"], ".ticket-canvas" if paste else ".react-flow__pane", mime_type="video/mp4", paste=paste)
        wait_for(automation, "return document.querySelectorAll('.react-flow__node').length===4;", f"video {'paste' if paste else 'drop'}")
        created = next(nid for nid in dom.node_ids(automation) if nid not in before)
        _wait_media_ready(automation, created, "video", "created video ready")
        _delete_selected_node(automation, created, 3)

    automation.eval(f"document.querySelector('[data-id=\"{video_id}\"] video').muted=true;return true;")
    dom.click(automation, f"[data-testid=video-play-{video_id}]")
    wait_for(automation, f"const v=document.querySelector('[data-id=\"{video_id}\"] video');return !v.paused&&v.currentTime>0;", "video play")
    dom.wait_selector(automation, f"[data-testid=video-scrubber-{video_id}]", "video scrubber visible")
    _click_slider_at(automation, f'[data-testid="video-scrubber-{video_id}"] .media-scrubber-control', 0.35)
    wait_for(automation, f"const v=document.querySelector('[data-id=\"{video_id}\"] video');return !v.seeking&&Math.abs(v.currentTime-3.5)<0.5;", "video click seek")
    dom.drag_slider(automation, f'[data-testid="video-scrubber-{video_id}"] .media-scrubber-control', 0.35, 0.7)
    wait_for(automation, f"const v=document.querySelector('[data-id=\"{video_id}\"] video');return !v.seeking&&v.currentTime>6.0;", "video drag seek")
    dom.click(automation, f"[data-testid=video-play-{video_id}]")
    wait_for(automation, f"return document.querySelector('[data-id=\"{video_id}\"] video').paused;", "video pause")
    dom.wait_selector(automation, f"[data-testid=video-scrubber-{video_id}]", "video scrubber hidden", absent=True)

    ind = automation.eval(
        f"const i=document.querySelector('[data-testid=\"audio-waveform-{audio_id}\"]');if(!i)return null;"
        "const bars=[...i.querySelectorAll('span')];"
        "return {count:bars.length,heights:bars.map(b=>parseFloat(getComputedStyle(b).height)),"
        "playing:i.classList.contains('playing'),anim:bars.map(b=>getComputedStyle(b).animationName),"
        f"scrubbers:document.querySelectorAll('[data-id=\"{audio_id}\"] .audio-scrubber-row .media-scrubber').length}};"
    )
    assert ind and ind["count"] == 5 and ind["heights"] == [7, 14, 18, 11, 15] and not ind["playing"], ind
    assert all(a == "none" for a in ind["anim"]) and ind["scrubbers"] == 1, ind
    silent_geom = _assert_audio_card_geometry(automation, audio_id, playing=False)

    dom.click(automation, f"[data-testid=audio-play-{audio_id}]")
    wait_for(automation, f"const a=document.querySelector('[data-id=\"{audio_id}\"] audio');return !a.paused&&a.currentTime>0;", "audio play")
    wait_for(
        automation,
        f"const i=document.querySelector('[data-testid=\"audio-waveform-{audio_id}\"]');"
        "return !!i&&i.classList.contains('playing')&&[...i.querySelectorAll('span')].every(b=>getComputedStyle(b).animationName==='waveBounce');",
        "audio indicator waveBounce",
    )
    wait_for(automation, f"const h=parseFloat(getComputedStyle(document.querySelector('[data-id=\"{audio_id}\"] .audio-node-card')).height);return h>86&&h<90;", "audio expanded")
    _assert_audio_card_geometry(automation, audio_id, playing=True)
    _click_slider_at(automation, f'[data-testid="audio-scrubber-{audio_id}"] .media-scrubber-control', 0.5)
    wait_for(automation, f"const a=document.querySelector('[data-id=\"{audio_id}\"] audio');return !a.seeking&&Math.abs(a.currentTime-5)<0.5;", "audio click seek")
    dom.drag_slider(automation, f'[data-testid="audio-scrubber-{audio_id}"] .media-scrubber-control', 0.5, 0.8)
    wait_for(automation, f"const a=document.querySelector('[data-id=\"{audio_id}\"] audio');return !a.seeking&&a.currentTime>7.0;", "audio drag seek")

    automation.eval("window.dispatchEvent(new Event('blur'));return true;")
    wait_for(automation, f"return document.querySelector('[data-id=\"{audio_id}\"] audio').paused;", "blur pauses audio")
    wait_for(automation, f"return parseFloat(getComputedStyle(document.querySelector('[data-id=\"{audio_id}\"] .audio-node-card')).height)<65;", "audio collapses")
    wait_for(
        automation,
        f"const n=document.querySelector('[data-id=\"{audio_id}\"]'),h=n.querySelector('.react-flow__handle-right');"
        f"return Math.abs(h.getBoundingClientRect().top+h.getBoundingClientRect().height/2-n.getBoundingClientRect().top-{silent_geom['rightOffset']})<1;",
        "audio handle recentered",
    )

    dom.click(automation, f"[data-testid=audio-play-{audio_id}]")
    wait_for(automation, f"return !document.querySelector('[data-id=\"{audio_id}\"] audio').paused;", "audio replay before viewer")
    _open_node_viewer(automation, video_id)
    wait_for(automation, f"return document.querySelector('[data-id=\"{audio_id}\"] audio').paused;", "viewer pauses canvas audio")
    dom.close_viewer(automation)
    time.sleep(0.2)
    assert automation.eval(f"return document.querySelector('[data-id=\"{audio_id}\"] audio').paused;")

    # 从音频输出 Handle 拖线到视频播放按钮中心，验证仍能磁吸连线
    automation.eval(
        f"const s=document.querySelector('[data-id=\"{audio_id}\"] .source'),t=document.querySelector('[data-id=\"{video_id}\"] .video-inline-play');"
        "const a=s.getBoundingClientRect(),e=t.getBoundingClientRect(),b={bubbles:true,cancelable:true,view:window,button:0,buttons:1};"
        "s.dispatchEvent(new MouseEvent('mousedown',{...b,clientX:a.left+a.width/2,clientY:a.top+a.height/2}));"
        "await new Promise(res=>requestAnimationFrame(res));"
        "document.dispatchEvent(new MouseEvent('mousemove',{...b,clientX:e.left+e.width/2,clientY:e.top+e.height/2}));"
        "await new Promise(res=>requestAnimationFrame(()=>requestAnimationFrame(res)));return true;"
    )
    wait_for(automation, f"return document.querySelector('[data-id=\"{video_id}\"] .target')?.dataset.connectionSnap==='true';", "snap on video play button")
    automation.eval(
        f"const e=document.querySelector('[data-id=\"{video_id}\"] .video-inline-play').getBoundingClientRect();"
        "document.dispatchEvent(new MouseEvent('mouseup',{bubbles:true,cancelable:true,view:window,button:0,buttons:0,clientX:e.left+e.width/2,clientY:e.top+e.height/2}));return true;"
    )
    dom.wait_edges_and_refs(automation, 1, {video_id: 1}, check_config=False)
    assert automation.eval(f"return document.querySelector('[data-id=\"{video_id}\"] video').paused;")

    for kind, nid in (("video", video_id), ("audio", audio_id)):
        target = media_dir / f"export-{kind}{fixtures[kind].suffix}"
        dom.install_native_responses(automation, {"MediaFiles.ChooseExportPath": str(target)})
        dom.node_context(automation, nid, "node-context-export")
        media_fixtures.wait_export_bytes(target, fixtures[kind])
        wait_for(automation, "return document.activeElement?.classList.contains('ticket-canvas');", f"{kind} export canvas focus")

    # 单活跃播放仲裁 + 焦点自动暂停（.volume-control 豁免）
    # webkit2gtk4.1-2.54.5 / gstreamer1-1.28.10 下已播放并暂停过的 <video> 置 loop=true 再播后调用 pause() 会永久死锁主线程；
    # 夹具视频长 10s，改置 currentTime=0 避免循环触发该宿主缺陷（待 WebKitGTK 修复后恢复 loop=true）
    automation.eval(
        f"window.__players=[document.querySelector('[data-id=\"{audio_id}\"] audio'),document.querySelector('[data-id=\"{video_id}\"] video')];"
        "window.__players[0].loop=true;window.__players[1].currentTime=0;window.__players[1].muted=true;return true;"
    )
    _deselect(automation)
    dom.click(automation, f"[data-testid=video-play-{video_id}]")
    wait_for(automation, "return !window.__players[1].paused&&window.__players[1].currentTime>0;", "video before audio takeover")
    dom.click(automation, f"[data-testid=audio-play-{audio_id}]")
    wait_for(automation, "return window.__players[1].paused&&!window.__players[0].paused&&window.__players[0].currentTime>0;", "audio pauses video")

    _select_box(automation, [video_id])
    wait_for(automation, "return window.__players[0].paused;", "box select other node pauses audio")

    dom.click(automation, f"[data-testid=video-play-{video_id}]")
    wait_for(automation, "return !window.__players[1].paused;", "video play before focus checks")
    dom.click(automation, f'[data-id="{video_id}"]')
    dom.wait_selector(automation, "[data-testid=node-configuration-dock] [data-testid=configuration-prompt-input]", "dock prompt")
    automation.eval("document.querySelector('[data-testid=node-configuration-dock] [data-testid=configuration-prompt-input]').focus();return true;")
    wait_for(automation, "return window.__players[1].paused;", "dock focus pauses video")
    dom.close_config(automation)

    dom.click(automation, f"[data-testid=video-play-{video_id}]")
    wait_for(automation, "return !window.__players[1].paused&&window.__players[1].currentTime>0;", "video play before volume exemption")
    automation.eval("document.querySelector('[data-testid=hud-volume-mute]').focus();return true;")
    time.sleep(0.15)
    assert not automation.eval("return window.__players[1].paused;"), "volume control focus must exempt auto-pause"
    automation.eval("document.querySelector('[data-testid=toolbar-add]').focus();return true;")
    wait_for(automation, "return window.__players[1].paused;", "toolbar focus pauses video")

    # 场景 03：音频播放扩展态
    dom.click(automation, f"[data-testid=audio-play-{audio_id}]")
    wait_for(automation, "return !window.__players[0].paused&&window.__players[0].currentTime>0;", "audio scene playing")
    wait_for(
        automation,
        f"const card=document.querySelector('[data-id=\"{audio_id}\"] .audio-node-card');"
        "return parseFloat(getComputedStyle(card).height)>86;",
        "audio scene expanded",
    )
    ctx.capture_scene(automation, "kurobako-scene-03-audio-playing.png")

    # HUD 音量浮窗：静音正交、拖拽同步与 pointerup 延迟落盘、方向键/滚轮步进、视频连续性
    dom.real_click(automation, "[data-testid=hud-volume-mute]")
    wait_for(automation, "const p=document.querySelector('[data-testid=hud-volume-popover]');return p&&parseFloat(getComputedStyle(p).opacity)>0.95;", "hud volume popover")
    wait_for(
        automation,
        "return !window.__players[0].paused&&window.__players[0].muted&&window.__players[1].muted&&"
        "document.querySelector('[data-testid=hud-volume-value]')?.textContent.trim()==='0%';",
        "hud mute orthogonal",
    )
    dom.real_click(automation, "[data-testid=hud-volume-mute]")
    wait_for(automation, "return !window.__players[0].paused&&!window.__players[0].muted&&document.querySelector('[data-testid=hud-volume-value]')?.textContent.trim()==='50%';", "hud unmute")

    mid = dom.drag_slider(
        automation,
        "[data-testid=hud-volume-slider]",
        0.5,
        0.8,
        exit_outside=True,
        mid_check="return {val:document.querySelector('[data-testid=hud-volume-value]')?.textContent.trim(),"
        "stored:localStorage.getItem('kurobako.playback-volume'),vol:window.__players[0].volume,paused:window.__players[0].paused};",
    )
    assert mid["val"] == "80%" and mid["paused"] is False and abs(mid["vol"] - 0.64) < 0.01, mid
    assert mid["stored"] != '{"sliderPct":80,"muted":false}', mid
    wait_for(
        automation,
        "const s=JSON.parse(localStorage.getItem('kurobako.playback-volume')||'null');"
        "return s?.sliderPct===80&&s?.muted===false&&Math.abs(window.__players[0].volume-0.64)<0.01;",
        "hud volume persisted on pointerup",
    )

    dom.real_click(automation, "[data-testid=hud-volume-mute]")
    wait_for(automation, "return document.querySelector('[data-testid=hud-volume-mute]')?.getAttribute('aria-pressed')==='true';", "remute before arrow")
    dom.press_key(automation, '[data-testid=hud-volume-slider] input[type="range"]', "ArrowUp", focus=True)
    wait_for(automation, "return !window.__players[0].paused&&!window.__players[0].muted&&document.querySelector('[data-testid=hud-volume-value]')?.textContent.trim()==='85%';", "arrow up unmute step")
    _hit_wheel(automation, "[data-testid=hud-volume]", -120)
    wait_for(automation, "return document.querySelector('[data-testid=hud-volume-value]')?.textContent.trim()==='90%';", "wheel step")

    dom.real_click(automation, f"[data-testid=video-play-{video_id}]")
    wait_for(automation, "return !window.__players[1].paused&&window.__players[0].paused;", "video takeover")
    dom.real_click(automation, "[data-testid=hud-volume-mute]")
    wait_for(automation, "return !window.__players[1].paused&&window.__players[1].muted;", "mute preserves playing video")
    dom.real_click(automation, "[data-testid=hud-volume-mute]")
    wait_for(automation, "return !window.__players[1].paused&&!window.__players[1].muted;", "unmute preserves playing video")
    dom.drag_slider(automation, "[data-testid=hud-volume-slider]", 0.8, 0.5)
    wait_for(automation, "return document.querySelector('[data-testid=hud-volume-value]')?.textContent.trim()==='50%';", "restore 50%")
    automation.eval("document.activeElement?.blur?.();window.__players.forEach(p=>{p.loop=false;});return true;")
    dom.real_click(automation, f"[data-testid=video-play-{video_id}]")
    wait_for(automation, "return window.__players[1].paused;", "pause video before offscreen")

    # 离开视口释放媒体流，回到视口自动恢复
    automation.eval("document.querySelector('.react-flow__pane').dispatchEvent(new WheelEvent('wheel',{deltaX:10000,deltaY:10000,bubbles:true,cancelable:true}));return true;")
    wait_for(automation, "return window.__players.every(p=>!p.getAttribute('src')&&p.readyState===0&&p.paused);", "offscreen release")
    automation.eval("document.querySelector('.react-flow__pane').dispatchEvent(new WheelEvent('wheel',{deltaX:-10000,deltaY:-10000,bubbles:true,cancelable:true}));return true;")
    wait_for(automation, "return window.__players.every(p=>Boolean(p.getAttribute('src'))&&p.readyState>=1);", "offscreen restore")
    return audio_id, video_id


def _verify_viewer_volume(
    automation: Automation, bar_selector: str, media_selector: str, canvas_media_selector: str, play_selector: str, target_pct: int
) -> None:
    init = automation.eval(
        f"const m=document.querySelector({json.dumps(media_selector)}),s=document.querySelector('[data-testid=viewer-volume-slider] input[type=\"range\"]'),"
        f"v=document.querySelector('[data-testid=viewer-volume-value]'),bar=document.querySelector({json.dumps(bar_selector)}),wrap=document.querySelector('[data-testid=viewer-volume]');"
        "return {vol:m?.volume,muted:m?.muted,sn:s?.getAttribute('aria-valuenow'),vt:v?.textContent.trim(),inBar:Boolean(bar&&wrap&&bar.contains(wrap)),right:bar?.lastElementChild===wrap};"
    )
    assert abs(init["vol"] - 0.25) < 0.001 and not init["muted"] and init["sn"] == "50" and init["vt"] == "50", init
    assert init["inBar"] and init["right"], init

    automation.eval(f"const m=document.querySelector({json.dumps(media_selector)});if(m){{m.loop=true;m.currentTime=0;}}return true;")
    dom.real_click(automation, play_selector)
    wait_for(automation, f"const m=document.querySelector({json.dumps(media_selector)});return m&&!m.paused&&m.currentTime>0;", "viewer playing")
    dom.real_click(automation, "[data-testid=viewer-volume-mute]")
    wait_for(automation, "const p=document.querySelector('[data-testid=viewer-volume-popover]');return p&&parseFloat(getComputedStyle(p).opacity)>0.99;", "viewer volume popover")

    geom = automation.eval(
        f"const vr=document.querySelector('[data-testid=media-viewer]').getBoundingClientRect(),"
        f"sr=document.querySelector('[data-testid=media-viewer-stage]').getBoundingClientRect(),bar=document.querySelector({json.dumps(bar_selector)}),"
        "btn=document.querySelector('[data-testid=viewer-volume-mute]').getBoundingClientRect(),"
        "pop=document.querySelector('[data-testid=viewer-volume-popover]'),pr=pop.getBoundingClientRect(),"
        f"m=document.querySelector({json.dumps(media_selector)});"
        "return {paused:m?.paused,muted:m?.muted,above:pr.bottom<btn.top,centerDiff:Math.abs((pr.left+pr.width/2)-(btn.left+btn.width/2)),"
        "insideStage:pr.top>=sr.top&&pr.bottom<=sr.bottom&&pr.left>=sr.left&&pr.right<=sr.right,"
        "insideViewer:pr.top>=vr.top&&pr.bottom<=vr.bottom&&pr.left>=vr.left&&pr.right<=vr.right,"
        "sameBg:getComputedStyle(pop).backgroundColor===getComputedStyle(bar).backgroundColor};"
    )
    assert not geom["paused"] and geom["muted"] and geom["above"] and geom["centerDiff"] < 1.5, geom
    assert geom["insideStage"] and geom["insideViewer"] and geom["sameBg"], geom

    dom.real_click(automation, "[data-testid=viewer-volume-mute]")
    wait_for(automation, "return document.querySelector('[data-testid=viewer-volume-value]')?.textContent.trim()==='50';", "viewer unmute")

    frac = target_pct / 100.0
    dom.drag_slider(automation, "[data-testid=viewer-volume-slider]", 0.5, frac, vertical=True, exit_outside=True)
    wait_for(
        automation,
        f"const m=document.querySelector({json.dumps(media_selector)}),cm=document.querySelector({json.dumps(canvas_media_selector)}),"
        "vv=Number(document.querySelector('[data-testid=viewer-volume-value]')?.textContent.trim()),"
        "hv=document.querySelector('[data-testid=hud-volume-value]')?.textContent.trim(),g=(vv/100)**2;"
        f"return !m.paused&&Number.isInteger(vv)&&Math.abs(vv-{target_pct})<=2&&hv===`${{vv}}%`&&Math.abs(m.volume-g)<0.002&&Math.abs(cm.volume-g)<0.002;",
        "viewer volume cross-entry sync",
    )
    synced = int(dom.text_of(automation, "[data-testid=viewer-volume-value]"))
    dom.real_click(automation, "[data-testid=viewer-volume-mute]")
    wait_for(automation, "return document.querySelector('[data-testid=viewer-volume-mute]')?.getAttribute('aria-pressed')==='true';", "viewer remute")
    dom.press_key(automation, '[data-testid=viewer-volume-slider] input[type="range"]', "ArrowDown", focus=True)
    wait_for(automation, f"return Number(document.querySelector('[data-testid=viewer-volume-value]')?.textContent.trim())==={max(0, synced - 5)};", "viewer muted arrow down")
    _hit_wheel(automation, "[data-testid=viewer-volume]", -120)
    wait_for(automation, f"return Number(document.querySelector('[data-testid=viewer-volume-value]')?.textContent.trim())==={synced};", "viewer wheel restore")

    dom.drag_slider(automation, "[data-testid=viewer-volume-slider]", frac, 0.5, vertical=True, exit_outside=True)
    wait_for(automation, "return Math.abs(Number(document.querySelector('[data-testid=viewer-volume-value]')?.textContent.trim())-50)<=2;", "viewer near 50%")
    automation.eval(
        "const s=document.querySelector('[data-testid=viewer-volume-slider] input[type=\"range\"]');s.focus();"
        "for(let i=0;i<5;i++){const c=Number(s.getAttribute('aria-valuenow'));if(c===50)break;"
        "s.dispatchEvent(new KeyboardEvent('keydown',{key:c<50?'ArrowUp':'ArrowDown',bubbles:true,cancelable:true}));}return true;"
    )
    wait_for(automation, "return document.querySelector('[data-testid=viewer-volume-value]')?.textContent.trim()==='50'&&document.querySelector('[data-testid=hud-volume-value]')?.textContent.trim()==='50%';", "viewer exact 50%")
    automation.eval(f"document.activeElement?.blur?.();const m=document.querySelector({json.dumps(media_selector)});if(m){{m.loop=false;m.currentTime=0;}}return true;")
    dom.real_click(automation, play_selector)
    wait_for(automation, f"return document.querySelector({json.dumps(media_selector)}).paused;", "viewer pause after volume check")


def _contextmenu_stage(automation: Automation, *, expect_export_focus: bool = True) -> dict[str, Any]:
    res = automation.eval(
        "const st=document.querySelector('[data-testid=media-viewer-stage]');if(!st)throw new Error('missing stage');"
        "const r=st.getBoundingClientRect(),x=r.right-24,y=r.top+r.height*0.28,t=document.elementFromPoint(x,y);"
        "if(!t||!st.contains(t))throw new Error('stage obscured');"
        "const ev=new MouseEvent('contextmenu',{bubbles:true,cancelable:true,view:window,button:2,buttons:2,clientX:x,clientY:y});"
        "return {dispatched:t.dispatchEvent(ev),prevented:ev.defaultPrevented};"
    )
    assert res == {"dispatched": False, "prevented": True}, res
    focus_cond = "&&document.activeElement?.dataset.testid==='viewer-stage-export'" if expect_export_focus else ""
    wait_for(automation, f"return !!document.querySelector('[data-testid=viewer-stage-menu]'){focus_cond};", "viewer stage menu")
    bounds = automation.eval("const r=document.querySelector('[data-testid=viewer-stage-menu]').getBoundingClientRect();return {l:r.left,t:r.top,r:r.right,b:r.bottom,w:innerWidth,h:innerHeight};")
    assert bounds["l"] >= 0 and bounds["t"] >= 0 and bounds["r"] <= bounds["w"] and bounds["b"] <= bounds["h"], bounds
    return res


def _verify_viewer_specs_native_menu(automation: Automation, env: dict[str, str]) -> None:
    """真实指针验证查看器只读规格文本的原生菜单放行、未命中字符拦截与选区保持"""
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
        events = wait_pointer_event(automation, "contextmenu", "viewer specs outside selection", button=2, point=outside_point)
        assert trusted_events(events, "contextmenu", 2, prevented=True, point=outside_point), events
        assert trusted_events(events, "pointerup", 2, point=outside_point), events
        assert not automation.eval("return !!document.querySelector('[data-testid=viewer-stage-menu]');")
        automation.eval("window.getSelection().removeAllRanges();return true;")


def _verify_viewer_and_stage_menu(
    ctx: SuiteContext, automation: Automation, pid: int, project: str, image_node: str, audio_id: str, video_id: str, fixtures: dict[str, Any], media_dir: Path, env: dict[str, str]
) -> None:
    provider_id = providers.ensure_minimax_provider(
        automation,
        name="MiniMax 验收账号",
        models=("image-01",),
    )

    primary_path = fixtures["images"]["primary"][0]
    v2_path = fixtures["images"]["v2"][0]
    image_asset = dom.get_node(automation, image_node)["current_asset_id"]

    # 构造 2 个版本与生成元数据，验收查看器舞台菜单、版本导航与共享导出回执
    temp_node = dom.add_node_at(automation, "image", 1040, 650)
    v2_asset = dom.import_node_media(automation, temp_node, v2_path)
    automation.eval(
        f"const inp=await window.mygo.call('Assets.GetAsset',{json.dumps(v2_asset)});"
        f"await window.mygo.call('Assets.RecordAssetMetadata',{{asset_id:{json.dumps(image_asset)},project_id:{json.dumps(project)},"
        f"provider_id:{json.dumps(provider_id)},model_id:'image-01',input_mode:'reference',prompt:[{{type:'text',text:'雨夜街道推进镜头'}}],"
        "params_json:'{\"aspect_ratio\":\"16:9\",\"prompt_optimizer\":\"true\"}',created_at:0,"
        f"inputs:[{{slot_index:0,role:'reference',kind:'image',name:'输入.png',input_asset_id:{json.dumps(v2_asset)},input_blob_id:inp.blob_id,removed:false}}]}});return true;"
    )
    versions = db.insert_generation_versions(db.database_path_for_pid(pid), image_node, [image_asset, v2_asset])
    dom.mygo_call(automation, "Nodes.SelectNodeVersion", image_node, versions[-1]["id"])
    dom.node_context(automation, temp_node, "node-context-delete")
    dom.wait_selector(automation, f'[data-id="{temp_node}"]', "temp v2 node cleanup", absent=True)

    dom.wait_selector(automation, f"[data-testid=version-trigger-{image_node}]", "version trigger")
    if not dom.exists(automation, f"[data-testid=version-strip-{image_node}]"):
        dom.click(automation, f"[data-testid=version-trigger-{image_node}]")
    dom.wait_selector(automation, f'[data-version-id="{versions[0]["id"]}"] .version-thumbnail-select', "version 1 thumb")
    dom.double_click(automation, f'[data-version-id="{versions[0]["id"]}"] .version-thumbnail-select')
    dom.open_viewer(automation)
    wait_for(automation, "return document.querySelector('[data-testid=viewer-version-status]')?.textContent.includes('V1 / 共 2 版');", "viewer V1")

    tool_menus = automation.eval(
        "const res=[];for(const b of document.querySelectorAll('[data-testid=viewer-stage-tools] button, .viewer-stage-chrome button')){b.focus();const r=b.getBoundingClientRect();"
        "const ev=new MouseEvent('contextmenu',{bubbles:true,cancelable:true,button:2,clientX:r.x+r.width/2,clientY:r.y+r.height/2});"
        "b.dispatchEvent(ev);await new Promise(requestAnimationFrame);"
        "res.push({label:b.getAttribute('aria-label'),prevented:ev.defaultPrevented,focused:document.activeElement===b,menu:!!document.querySelector('[data-testid=viewer-stage-menu]')});}"
        "return res;"
    )
    assert tool_menus == [
        {"label": "生成信息", "prevented": True, "focused": True, "menu": False},
        {"label": "关闭", "prevented": True, "focused": True, "menu": False},
        {"label": "网格视图", "prevented": True, "focused": True, "menu": False},
        {"label": "裁剪", "prevented": True, "focused": True, "menu": False},
        {"label": "批注", "prevented": True, "focused": True, "menu": False},
        {"label": "局部重绘", "prevented": True, "focused": True, "menu": False},
        {"label": "改变视角", "prevented": True, "focused": True, "menu": False},
        {"label": "另存为", "prevented": True, "focused": True, "menu": False},
    ], tool_menus

    _contextmenu_stage(automation)
    assert dom.text_of(automation, "[data-testid=viewer-stage-metadata]") == "显示生成信息"
    dom.press_escape(automation)
    wait_for(automation, "return !document.querySelector('[data-testid=viewer-stage-menu]')&&document.activeElement?.dataset.testid==='media-viewer-stage';", "stage menu esc focus")

    dom.press_key(automation, "[data-testid=media-viewer-stage]", "F10", code="F10", shift=True, focus=True)
    wait_for(automation, "return !!document.querySelector('[data-testid=viewer-stage-menu]');", "Shift+F10 stage menu")
    dom.click(automation, "[data-testid=viewer-stage-metadata]")
    wait_for(automation, "const p=document.querySelector('[data-testid=viewer-metadata-panel]');return p&&p.textContent.includes('MiniMax 验收账号')&&p.textContent.includes('参考生成');", "metadata panel")

    # 规格文本选区右键放行由真实指针在视频查看器阶段验证

    # 共享导出协调（禁用重入、另存为回执与取消静默）
    _install_deferred_export(automation)
    try:
        dom.click(automation, "[data-testid=media-viewer] [aria-label=另存为]")
        wait_for(automation, "return document.querySelector('[data-testid=media-export-feedback]')?.dataset.state==='choosing';", "export choosing")
        dom.click(automation, "[data-testid=media-viewer] [aria-label=另存为]")
        assert automation.eval("return window.__e2eExport.count;") == 1
        _contextmenu_stage(automation, expect_export_focus=False)
        assert automation.eval("const i=document.querySelector('[data-testid=viewer-stage-export]');return i?.getAttribute('aria-disabled')==='true'&&i.textContent.includes('正在保存');")
        dom.press_escape(automation)
        dom.press_key(automation, "[data-testid=media-viewer-stage]", "ArrowRight", code="ArrowRight", focus=True)
        wait_for(automation, "return document.querySelector('[data-testid=viewer-version-status]')?.textContent.includes('V2 / 共 2 版');", "viewer V2 while exporting")
        out_img = media_dir / "stage-export.png"
        _resolve_deferred_export(automation, out_img)
        media_fixtures.wait_export_bytes(out_img, primary_path)
        wait_for(automation, "return document.querySelector('[data-testid=media-export-feedback]')?.dataset.state==='saved';", "viewer export saved")
        dom.close_viewer(automation)
        wait_for(automation, f"const f=document.querySelector('[data-testid=media-export-feedback][data-placement=canvas]');return f?.dataset.state==='saved'&&f.textContent.includes({json.dumps(str(out_img))});", "canvas export receipt")

        _open_node_viewer(automation, image_node)
        dom.click(automation, "[data-testid=media-viewer] [aria-label=另存为]")
        wait_for(automation, "return document.querySelector('[data-testid=media-export-feedback]')?.dataset.state==='choosing';", "cancel choosing")
        _resolve_deferred_export(automation, "")
        dom.wait_selector(automation, "[data-testid=media-export-feedback]", "cancel silent", absent=True)
        dom.close_viewer(automation)
    finally:
        _uninstall_deferred_export(automation)

    # 切回 V1（primary.png）并清理版本行以保持重启单节点干净状态
    dom.mygo_call(automation, "Nodes.SelectNodeVersion", image_node, versions[0]["id"])
    db.delete_generation_versions(db.database_path_for_pid(pid), [v["id"] for v in versions])
    dom.flush_pending(automation)

    # 视频查看器：键盘隔离、音量同步、scene-08、离开视口保留流（emptied===0）
    _open_node_viewer(automation, video_id)
    before_canvas = dom.mygo_call(automation, "Projects.GetCanvas", project)
    dom.press_key(automation, "[data-testid=media-viewer] [aria-label=关闭]", "Delete", focus=True)
    dom.press_key(automation, "[data-testid=media-viewer] [aria-label=关闭]", "z", control=True)
    time.sleep(0.2)
    assert dom.mygo_call(automation, "Projects.GetCanvas", project) == before_canvas

    specs = dom.text_of(automation, "[data-testid=media-viewer] [data-testid=viewer-specs]")
    assert "160×90" in specs and "10 fps" in specs and "0:10" in specs, specs
    _verify_viewer_specs_native_menu(automation, env)
    _verify_viewer_volume(automation, "[data-testid=media-viewer-video-controls]", "[data-testid=media-viewer] video", f'[data-id="{video_id}"] video', "[data-testid=viewer-video-play]", 60)

    automation.eval("document.querySelector('[data-testid=media-viewer] video').muted=true;return true;")
    dom.click(automation, "[data-testid=viewer-video-play]")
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
    time.sleep(0.25)
    assert automation.eval(
        f"return [document.querySelector('[data-testid=media-viewer] video'),document.querySelector('[data-id=\"{video_id}\"] video')]"
        ".every(p=>Boolean(p.getAttribute('src'))&&p.readyState>=1)&&window.__offscreenEmptied===0;"
    ), "viewer must retain active stream when node moves offscreen"
    automation.eval(
        f"window.__rel=[document.querySelector('[data-testid=media-viewer] video'),document.querySelector('[data-id=\"{video_id}\"] video')];return true;"
    )
    dom.close_viewer(automation)
    wait_for(automation, "return !window.__rel[0].isConnected&&!window.__rel[0].getAttribute('src')&&!window.__rel[1].getAttribute('src')&&window.__offscreenEmptied>=1;", "offscreen release after viewer close")
    automation.eval("document.querySelector('.react-flow__pane').dispatchEvent(new WheelEvent('wheel',{deltaX:-10000,deltaY:-10000,bubbles:true,cancelable:true}));return true;")
    wait_for(automation, f"return Boolean(document.querySelector('[data-id=\"{video_id}\"] video')?.getAttribute('src'));", "video back in viewport")

    # 音频查看器：Wavesurfer、对齐、音量同步、波形右键不改进度、scene-06
    dom.click(automation, "[data-testid=zoom-fit]")
    time.sleep(0.35)
    _open_node_viewer(automation, audio_id)
    dom.wait_selector(automation, "[data-testid=viewer-audio-waveform][data-ready=true]", "viewer waveform ready")
    align = automation.eval(
        "const w=document.querySelector('[data-testid=media-viewer-waveform]').getBoundingClientRect(),b=document.querySelector('[data-testid=media-viewer-audio-controls]').getBoundingClientRect();"
        "return {l:Math.abs(w.left-b.left),r:Math.abs(w.right-b.right)};"
    )
    assert align["l"] < 2 and align["r"] < 2, align
    _verify_viewer_volume(automation, "[data-testid=media-viewer-audio-controls]", "[data-testid=media-viewer] audio", f'[data-id="{audio_id}"] audio', "[data-testid=viewer-audio-play]", 80)

    automation.eval("document.querySelector('[data-testid=media-viewer] audio').currentTime=2;return true;")
    time.sleep(0.2)
    wave_rc = automation.eval(
        "const wf=document.querySelector('[data-testid=media-viewer-waveform]'),au=document.querySelector('[data-testid=media-viewer] audio'),r=wf.getBoundingClientRect();"
        "const b={bubbles:true,cancelable:true,view:window,button:2,buttons:2,clientX:r.left+r.width*0.5,clientY:r.top+r.height*0.5,pointerId:31,pointerType:'mouse',isPrimary:true};"
        "wf.dispatchEvent(new PointerEvent('pointerdown',b));wf.dispatchEvent(new PointerEvent('pointerup',{...b,buttons:0}));"
        "const ev=new MouseEvent('contextmenu',b);return {d:wf.dispatchEvent(ev),p:ev.defaultPrevented,t:au.currentTime,menu:!!document.querySelector('[data-testid=viewer-stage-menu]')};"
    )
    assert not wave_rc["d"] and wave_rc["p"] and not wave_rc["menu"] and abs(wave_rc["t"] - 2) < 0.25, wave_rc

    _click_slider_at(automation, "[data-testid=media-viewer-waveform]", 0.5)
    wait_for(automation, "return Math.abs(document.querySelector('[data-testid=media-viewer] audio').currentTime-5)<0.6;", "viewer waveform seek")
    ctx.capture_scene(automation, "kurobako-scene-06-media-viewer.png")
    dom.close_viewer(automation)


def _run_first(ctx: SuiteContext, automation: Automation, _window: int, pid: int, temp_path: Path, env: dict[str, str]) -> dict[str, Any]:
    media_dir = temp_path / "media"
    fixtures = _make_fixtures(media_dir)
    project = dom.create_project(automation, "Media Playback")

    image_node = _verify_image_flow(automation, project, fixtures, media_dir)
    audio_id, video_id = _verify_canvas_playback_and_hud_volume(ctx, automation, fixtures, media_dir)
    _verify_viewer_and_stage_menu(ctx, automation, pid, project, image_node, audio_id, video_id, fixtures, media_dir, env)

    # 跨项目关闭/重开释放流后设置 70% 全局音量验证跨重启持久化
    dom.back_to_projects(automation)
    wait_for(automation, "[...document.querySelectorAll('video,audio')].every(p=>!p.getAttribute('src')&&p.paused);", "project close releases streams")
    dom.open_project(automation, project)
    wait_for(automation, f"return document.querySelectorAll('.react-flow__node').length===3&&Boolean(document.querySelector('[data-id=\"{video_id}\"] video')?.getAttribute('src'));", "project reopen restores")

    dom.real_click(automation, "[data-testid=hud-volume-mute]")
    wait_for(automation, "const p=document.querySelector('[data-testid=hud-volume-popover]');return p&&parseFloat(getComputedStyle(p).opacity)>0.95;", "open hud volume")
    dom.drag_slider(automation, "[data-testid=hud-volume-slider]", 0.5, 0.7)
    wait_for(automation, "return document.querySelector('[data-testid=hud-volume-value]')?.textContent.trim()==='70%';", "persist 70%")
    dom.flush_pending(automation)
    batch_export_flow.verify_batch_export_flow(
        automation, pid, temp_path, fixtures, deselect=_deselect, select_box=_select_box
    )
    dom.flush_pending(automation)
    automation.menu("文件", "退出 Kurobako")
    return {"project": project, "image_node": image_node, "video_id": video_id, "primary_bytes": fixtures["images"]["primary"][0].read_bytes(), "media_dir": str(media_dir)}


def _run_restart(ctx: SuiteContext, automation: Automation, _window: int, _pid: int, state: dict[str, Any], _temp_path: Path, _env: dict[str, str]) -> None:
    project, image_node, video_id = state["project"], state["image_node"], state["video_id"]
    dom.open_project(automation, project)
    wait_for(automation, "return document.querySelectorAll('.react-flow__node').length===3&&[...document.querySelectorAll('video,audio')].every(p=>Boolean(p.getAttribute('src'))&&p.readyState>=1);", "restored players")
    vol = automation.eval(
        "const players=[...document.querySelectorAll('video,audio')],s=document.querySelector('[data-testid=hud-volume-slider] input[type=\"range\"]');"
        "return {sn:s?.getAttribute('aria-valuenow'),ro:document.querySelector('[data-testid=hud-volume-value]')?.textContent.trim(),"
        "vols:players.map(p=>p.volume),mutes:players.map(p=>p.muted)};"
    )
    assert vol["sn"] == "70" and vol["ro"] == "70%" and all(abs(v - 0.49) < 0.01 for v in vol["vols"]) and not any(vol["mutes"]), vol
    dom.wait_edges_and_refs(automation, 1, {video_id: 1}, check_config=False)
    _wait_image(automation, image_node, 7, 3)

    reopened_export = Path(state["media_dir"]) / "reopened-export.png"
    dom.install_native_responses(automation, {"MediaFiles.ChooseExportPath": str(reopened_export)})
    dom.node_context(automation, image_node, "node-context-export")
    media_fixtures.wait_export_bytes(reopened_export, state["primary_bytes"])
    ctx.capture_screenshot(automation)
    dom.flush_pending(automation)
    automation.menu("文件", "退出 Kurobako")


def _run_short_viewer(ctx: SuiteContext) -> None:
    with ctx.make_temp_dir("kb-short-v-") as temp:
        temp_path = Path(temp)
        long_audio = _run_ffmpeg(
            ["-f", "lavfi", "-i", "sine=frequency=440:sample_rate=8000", "-t", "4", "-ac", "1", "-c:a", "pcm_s16le"],
            temp_path / ("long-audio-recording-2026-session-master-" + "x" * 72 + ".wav"),
        )
        socket_path = temp_path / "automation.sock"
        from e2e.harness import make_app_env
        import os

        env = make_app_env(os.environ.copy(), temp_path / "config", temp_path / "data", socket_path, extra=ctx.extra_env)
        with isolated_desktop(temp_path, env, content_size="860x560"):
            def _flow(automation: Automation, _w: int, _p: int) -> None:
                dom.create_project(automation, "Short Viewer")
                audio_node = dom.add_node(automation, "audio")
                dom.import_node_media(automation, audio_node, long_audio)
                _open_node_viewer(automation, audio_node)
                dom.wait_selector(automation, "[data-testid=viewer-audio-waveform][data-ready=true]", "short waveform")
                dom.real_click(automation, "[data-testid=viewer-audio-play]")
                wait_for(automation, "const a=document.querySelector('[data-testid=media-viewer] audio');return a&&!a.paused&&a.currentTime>0;", "short playing")
                dom.real_click(automation, "[data-testid=viewer-volume-mute]")
                wait_for(automation, "const p=document.querySelector('[data-testid=viewer-volume-popover]');return p&&parseFloat(getComputedStyle(p).opacity)>0.99;", "short popover")
                b = automation.eval(
                    "const v=document.querySelector('[data-testid=media-viewer]').getBoundingClientRect(),"
                    "s=document.querySelector('[data-testid=media-viewer-stage]').getBoundingClientRect(),"
                    "f=document.querySelector('[data-testid=viewer-footer]').getBoundingClientRect(),"
                    "p=document.querySelector('[data-testid=viewer-volume-popover]').getBoundingClientRect();"
                    "return {w:innerWidth,h:innerHeight,pt:p.top,pb:p.bottom,st:s.top,sb:s.bottom,vt:v.top,vb:v.bottom,fb:f.bottom,"
                    "inVp:p.left>=0&&p.right<=innerWidth&&p.top>=0&&p.bottom<=innerHeight};"
                )
                assert b["w"] == 860 and b["h"] == 560 and b["inVp"], b
                assert b["pt"] >= b["st"] and b["pb"] <= b["sb"] and b["pt"] >= b["vt"] and b["pb"] <= b["vb"] and b["fb"] <= b["vb"] + 0.5, b
                dom.press_escape(automation, "[data-testid=media-viewer]")
                dom.wait_selector(automation, "[data-testid=media-viewer]", "short viewer close", absent=True)
                dom.flush_pending(automation)
                automation.menu("文件", "退出 Kurobako")

            launch_and_run(ctx.app, env, socket_path, temp_path / "short-viewer.log", _flow)


def run(ctx: SuiteContext) -> None:
    run_two_phase_suite(
        ctx,
        lambda a, w, p, tp, env: _run_first(ctx, a, w, p, tp, env),
        lambda a, w, p, st, tp, env: _run_restart(ctx, a, w, p, st, tp, env),
    )
    _run_short_viewer(ctx)
