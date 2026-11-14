#!/usr/bin/env python3
import base64
import importlib.util
import json
import subprocess
from pathlib import Path

spec = importlib.util.spec_from_file_location("ticket04", Path(__file__).with_name("e2e-ticket04.py"))
previous = importlib.util.module_from_spec(spec)
spec.loader.exec_module(previous)
harness = previous.harness

spec = importlib.util.spec_from_file_location("ticket03", Path(__file__).with_name("e2e-ticket03.py"))
ticket03 = importlib.util.module_from_spec(spec)
spec.loader.exec_module(ticket03)
connect = ticket03.connect

spec = importlib.util.spec_from_file_location("ticket02", Path(__file__).with_name("e2e-ticket02.py"))
ticket02 = importlib.util.module_from_spec(spec)
spec.loader.exec_module(ticket02)


def click(automation, selector):
    previous.click(automation, selector)


def wait_counts(automation, edges, references):
    harness.wait_for(
        automation,
        f"return document.querySelectorAll('.react-flow__edge').length==={edges} && "
        f"document.querySelectorAll('[data-reference-source]').length==={references}",
        "edges and references",
    )


def click_at(automation, selector, fraction=0.5):
    point = automation.eval(
        f"""
        const element=document.querySelector({json.dumps(selector)});
        if(!element)throw new Error('missing '+{json.dumps(selector)});
        const bounds=element.getBoundingClientRect();
        const pointerX=bounds.left+bounds.width*{fraction},pointerY=bounds.top+bounds.height/2;
        const base={{bubbles:true,cancelable:true,view:window,button:0,pointerId:1,pointerType:'mouse',isPrimary:true}};
        element.dispatchEvent(new PointerEvent('pointerdown',{{...base,buttons:1,clientX:pointerX,clientY:pointerY}}));
        await new Promise(resolve=>requestAnimationFrame(resolve));
        element.dispatchEvent(new PointerEvent('pointerup',{{...base,buttons:0,clientX:pointerX,clientY:pointerY}}));
        return true
        """
    )
    assert point is True


def drag_slider(automation, selector, start_fraction, end_fraction):
    automation.eval(
        f"""
        const element=document.querySelector({json.dumps(selector)});
        if(!element)throw new Error('missing '+{json.dumps(selector)});
        const bounds=element.getBoundingClientRect();
        const trackY=bounds.top+bounds.height/2;
        const base={{bubbles:true,cancelable:true,view:window,button:0,pointerId:1,pointerType:'mouse',isPrimary:true}};
        element.dispatchEvent(new PointerEvent('pointerdown',{{...base,buttons:1,clientX:bounds.left+bounds.width*{start_fraction},clientY:trackY}}));
        await new Promise(resolve=>requestAnimationFrame(resolve));
        element.dispatchEvent(new PointerEvent('pointermove',{{...base,buttons:1,clientX:bounds.left+bounds.width*{end_fraction},clientY:trackY}}));
        await new Promise(resolve=>requestAnimationFrame(resolve));
        element.dispatchEvent(new PointerEvent('pointerup',{{...base,buttons:0,clientX:bounds.left+bounds.width*{end_fraction},clientY:trackY}}));
        return true
        """
    )


def import_media(automation, path: Path, expected_count: int):
    previous.install_native_responses(
        automation,
        {"MediaFiles.ChooseMedia": str(path)},
    )
    before = set(previous.node_ids(automation))
    click(automation, "[data-testid=toolbar-import]")
    harness.wait_for(
        automation,
        f"return document.querySelectorAll('.react-flow__node').length==={expected_count}",
        "imported media node",
    )
    return next(iter(set(previous.node_ids(automation)) - before))


def media_event_script(path: Path, target: str, *, paste: bool = False):
    payload = base64.b64encode(path.read_bytes()).decode()
    event_name = "paste" if paste else "drop"
    data_name = "clipboardData" if paste else "dataTransfer"
    return f"""
    (() => {{
      const bytes = Uint8Array.from(
        atob({json.dumps(payload)}),
        (character) => character.charCodeAt(0)
      );
      const file = new File([bytes], {json.dumps(path.name)}, {{ type: "video/mp4" }});
      const data = {{ types: ["Files"], files: [file], dropEffect: "copy" }};
      const target = document.querySelector({json.dumps(target)});
      if (!target) throw new Error("missing event target");
      const bounds = target.getBoundingClientRect();
      const event = new Event({json.dumps(event_name)}, {{
        bubbles: true,
        cancelable: true,
      }});
      Object.defineProperties(event, {{
        clientX: {{ value: bounds.left + bounds.width * 0.72 }},
        clientY: {{ value: bounds.top + bounds.height * 0.78 }},
        {json.dumps(data_name)}: {{ value: data }},
      }});
      target.dispatchEvent(event);
      return true;
    }})()
    """


def wait_video_ready(automation, node_id, label):
    harness.wait_for(
        automation,
        f"const video=document.querySelector('[data-id=\"{node_id}\"] video');"
        "return video && Boolean(video.getAttribute('src')) && video.readyState>=1",
        label,
    )


def delete_node(automation, node_id, expected_count):
    previous.set_deselected(automation)
    click(automation, f'[data-id="{node_id}"]')
    harness.wait_for(
        automation,
        f"return document.querySelector('[data-id=\"{node_id}\"]').classList.contains('selected')",
        "temporary node selection",
    )
    automation.eval(
        """
        const canvas=document.querySelector('.ticket-canvas');
        canvas.focus();
        canvas.dispatchEvent(new KeyboardEvent('keydown',{key:'Delete',bubbles:true,cancelable:true}));
        return true
        """
    )
    harness.wait_for(
        automation,
        f"return document.querySelectorAll('.react-flow__node').length==={expected_count}",
        "temporary node deletion",
    )


def verify_browser_imports(automation, video_path: Path):
    previous.set_deselected(automation)
    before_drop = set(previous.node_ids(automation))
    automation.eval(media_event_script(video_path, ".react-flow__pane"))
    harness.wait_for(
        automation,
        "return document.querySelectorAll('.react-flow__node').length===3",
        "drop-created video node",
    )
    drop_video_id = next(iter(set(previous.node_ids(automation)) - before_drop))
    wait_video_ready(automation, drop_video_id, "drop-imported video ready")
    delete_node(automation, drop_video_id, 2)

    previous.set_deselected(automation)
    before_paste = set(previous.node_ids(automation))
    automation.eval(media_event_script(video_path, ".ticket-canvas", paste=True))
    harness.wait_for(
        automation,
        "return document.querySelectorAll('.react-flow__node').length===3",
        "paste-created video node",
    )
    paste_video_id = next(iter(set(previous.node_ids(automation)) - before_paste))
    wait_video_ready(automation, paste_video_id, "paste-imported video ready")
    delete_node(automation, paste_video_id, 2)
    wait_counts(automation, 1, 1)


def flow(automation, window, _pid, screenshot):
    paths = {}
    for kind, extension, source, codec, duration, extra in [
        ("video", ".mp4", "color=size=160x90:rate=10", "libx264", "4", []),
        ("audio", ".wav", "sine=frequency=440:sample_rate=8000", "pcm_s16le", "2", ["-ac", "1"]),
    ]:
        path = previous.MEDIA_DIR / ("sample" + extension)
        subprocess.run(
            [
                "ffmpeg",
                "-v",
                "error",
                "-f",
                "lavfi",
                "-i",
                source,
                "-t",
                duration,
                *extra,
                "-c",
                codec,
                str(path),
            ],
            check=True,
        )
        paths[kind] = path

    harness.wait_for(
        automation,
        "return !!document.querySelector('[data-testid=create-project-input]')",
        "entry",
    )
    harness.set_input(automation, "create-project-input", "Ticket 05")
    automation.eval(
        "document.querySelector('[data-testid=create-project-submit]').click();return true"
    )
    harness.wait_for(
        automation,
        "return !!document.querySelector('.ticket-canvas')",
        "canvas",
    )

    audio_id = import_media(automation, paths["audio"], 1)
    harness.wait_for(
        automation,
        f"const audio=document.querySelector('[data-id=\"{audio_id}\"] audio');"
        "return audio && Boolean(audio.getAttribute('src')) && audio.readyState>=1",
        "audio ready",
    )
    video_id = import_media(automation, paths["video"], 2)
    wait_video_ready(automation, video_id, "video ready")
    ratio = automation.eval(
        f"const bounds=document.querySelector('[data-id=\"{video_id}\"] video').getBoundingClientRect();"
        "return {width:bounds.width,height:bounds.height}"
    )
    assert abs(ratio["width"] - 224) < 0.5, ratio
    assert abs(ratio["width"] / ratio["height"] - 16 / 9) < 0.02, ratio

    temporary_video_id = import_media(automation, paths["video"], 3)
    harness.wait_for(
        automation,
        f"return !!document.querySelector('[data-id=\"{temporary_video_id}\"] video')",
        "temporary video",
    )
    click(automation, f'[data-id="{temporary_video_id}"]')
    harness.wait_for(
        automation,
        f"return document.querySelector('[data-id=\"{temporary_video_id}\"]').classList.contains('selected')",
        "temporary video selection",
    )
    automation.eval(
        """
        const canvas=document.querySelector('.ticket-canvas');
        canvas.focus();
        canvas.dispatchEvent(new KeyboardEvent('keydown',{key:'Delete',bubbles:true,cancelable:true}));
        return true
        """
    )
    harness.wait_for(
        automation,
        "return document.querySelectorAll('.react-flow__node').length===2",
        "selected node deletion",
    )

    automation.eval(
        f"const video=document.querySelector('[data-id=\"{video_id}\"] video');video.muted=true;return true"
    )
    click(automation, f"[data-testid=video-play-{video_id}]")
    harness.wait_for(
        automation,
        f"const video=document.querySelector('[data-id=\"{video_id}\"] video');"
        "return !video.paused && video.currentTime>0",
        "video playback",
    )
    assert not automation.eval(
        "return !!document.querySelector('[data-testid=node-configuration-dock]')"
    )
    click_at(automation, f'[data-testid="video-scrubber-{video_id}"] [role=slider]', 0.35)
    harness.wait_for(
        automation,
        f"const video=document.querySelector('[data-id=\"{video_id}\"] video');"
        "return !video.seeking && Math.abs(video.currentTime-1.4)<0.35",
        "video progress click seek",
    )
    drag_slider(
        automation,
        f'[data-testid="video-scrubber-{video_id}"] [role=slider]',
        0.35,
        0.7,
    )
    harness.wait_for(
        automation,
        f"const video=document.querySelector('[data-id=\"{video_id}\"] video');"
        "return !video.seeking && video.currentTime>2.4",
        "video progress drag seek",
    )
    click(automation, f"[data-testid=video-play-{video_id}]")
    harness.wait_for(
        automation,
        f"return document.querySelector('[data-id=\"{video_id}\"] video').paused",
        "video pause",
    )

    harness.wait_for(
        automation,
        f"return document.querySelector('[data-testid=\"waveform-{audio_id}\"]')?.dataset.ready==='true'",
        "wavesurfer ready",
    )
    base_handle_offset = automation.eval(
        f"""
        const node=document.querySelector('[data-id="{audio_id}"]');
        const handle=node.querySelector('.react-flow__handle-right');
        const nodeBounds=node.getBoundingClientRect(),handleBounds=handle.getBoundingClientRect();
        return handleBounds.top+handleBounds.height/2-nodeBounds.top
        """
    )
    click(automation, f"[data-testid=audio-play-{audio_id}]")
    harness.wait_for(
        automation,
        f"const audio=document.querySelector('[data-id=\"{audio_id}\"] audio');"
        "return !audio.paused && audio.currentTime>0",
        "audio playback",
    )
    harness.wait_for(
        automation,
        f"return document.querySelector('[data-id=\"{audio_id}\"] .audio-node-card').getBoundingClientRect().height>86",
        "audio expanded height",
    )
    expanded_handle_offset = automation.eval(
        f"""
        const node=document.querySelector('[data-id="{audio_id}"]');
        const handle=node.querySelector('.react-flow__handle-right');
        const nodeBounds=node.getBoundingClientRect(),handleBounds=handle.getBoundingClientRect();
        return handleBounds.top+handleBounds.height/2-nodeBounds.top
        """
    )
    assert expanded_handle_offset > base_handle_offset + 8, (
        base_handle_offset,
        expanded_handle_offset,
    )
    click_at(automation, f'[data-id="{audio_id}"] .audio-waveform-canvas', 0.5)
    harness.wait_for(
        automation,
        f"const audio=document.querySelector('[data-id=\"{audio_id}\"] audio');"
        "return !audio.seeking && Math.abs(audio.currentTime-1)<0.3",
        "waveform seek",
    )
    drag_slider(
        automation,
        f'[data-testid="audio-scrubber-{audio_id}"] [role=slider]',
        0.5,
        0.8,
    )
    harness.wait_for(
        automation,
        f"const audio=document.querySelector('[data-id=\"{audio_id}\"] audio');"
        "return !audio.seeking && audio.currentTime>1.3",
        "audio progress drag seek",
    )
    automation.eval("window.dispatchEvent(new Event('blur'));return true")
    harness.wait_for(
        automation,
        f"return document.querySelector('[data-id=\"{audio_id}\"] audio').paused",
        "blur auto pause",
    )
    harness.wait_for(
        automation,
        f"return document.querySelector('[data-id=\"{audio_id}\"] .audio-node-card').getBoundingClientRect().height<70",
        "audio collapse",
    )
    harness.wait_for(
        automation,
        f"""
        const node=document.querySelector('[data-id="{audio_id}"]');
        const handle=node.querySelector('.react-flow__handle-right');
        const nodeBounds=node.getBoundingClientRect(),handleBounds=handle.getBoundingClientRect();
        return Math.abs(handleBounds.top+handleBounds.height/2-nodeBounds.top-{base_handle_offset})<1
        """,
        "audio handle recenter",
    )

    click(automation, f"[data-testid=audio-play-{audio_id}]")
    harness.wait_for(
        automation,
        f"return !document.querySelector('[data-id=\"{audio_id}\"] audio').paused",
        "audio replay",
    )
    automation.eval(
        f"""
        const node=document.querySelector('[data-id="{video_id}"]');
        const bounds=node.getBoundingClientRect();
        node.dispatchEvent(new MouseEvent('dblclick',{{
          bubbles:true,cancelable:true,view:window,detail:2,
          clientX:bounds.left+24,clientY:bounds.top+24,
        }}));
        return true
        """
    )
    harness.wait_for(
        automation,
        "return !!document.querySelector('[aria-label=媒体查看器]')",
        "video viewer",
    )
    harness.wait_for(
        automation,
        f"return document.querySelector('[data-id=\"{audio_id}\"] audio').paused",
        "viewer pauses canvas audio",
    )
    click(automation, ".media-viewer [aria-label=关闭]")
    harness.wait_for(
        automation,
        "return !document.querySelector('[aria-label=媒体查看器]')",
        "viewer close",
    )

    connect(automation, audio_id, video_id)
    wait_counts(automation, 1, 1)

    for kind, node_id in (("video", video_id), ("audio", audio_id)):
        target = previous.MEDIA_DIR / f"export-{kind}{paths[kind].suffix}"
        previous.install_native_responses(
            automation,
            {"MediaFiles.ChooseExportPath": str(target)},
        )
        previous.node_context(automation, node_id, "node-context-export")
        previous.wait_export(target, paths[kind].read_bytes())

    automation.eval("window.__players=[...document.querySelectorAll('video,audio')];return true")
    automation.eval(
        f"const video=document.querySelector('[data-id=\"{video_id}\"] video');video.muted=true;return true"
    )
    previous.set_deselected(automation)
    click(automation, f"[data-testid=video-play-{video_id}]")
    click(automation, f"[data-testid=audio-play-{audio_id}]")
    harness.wait_for(
        automation,
        f"return window.__players.length===2 && "
        f"document.querySelector('[data-id=\"{video_id}\"] video').paused && "
        f"!document.querySelector('[data-id=\"{audio_id}\"] audio').paused && "
        f"document.querySelector('[data-id=\"{audio_id}\"] audio').currentTime>0",
        "starting audio pauses video",
    )
    ticket02.select_box(automation, [video_id])
    harness.wait_for(
        automation,
        f"return document.querySelector('[data-id=\"{video_id}\"]').classList.contains('selected') && "
        f"!document.querySelector('[data-testid=node-configuration-dock]')",
        "box selection without configuration",
    )
    harness.wait_for(
        automation,
        f"return document.querySelector('[data-id=\"{audio_id}\"] audio').paused",
        "box selecting another node pauses audio",
    )
    click(automation, f"[data-testid=audio-play-{audio_id}]")
    harness.wait_for(
        automation,
        f"return !document.querySelector('[data-id=\"{audio_id}\"] audio').paused",
        "audio replay while another node stays selected",
    )
    click(automation, f"[data-testid=video-play-{video_id}]")
    harness.wait_for(
        automation,
        f"return !document.querySelector('[data-id=\"{video_id}\"] video').paused",
        "video playback after selection",
    )
    harness.wait_for(
        automation,
        f"return document.querySelector('[data-id=\"{audio_id}\"] audio').paused",
        "starting video pauses audio",
    )
    click(automation, f'[data-id="{video_id}"]')
    harness.wait_for(
        automation,
        "return !!document.querySelector('.node-configuration textarea[aria-label=提示词]')",
        "configuration prompt field",
    )
    automation.eval(
        "const field=document.querySelector('.node-configuration textarea[aria-label=提示词]');"
        "field.focus();return true"
    )
    harness.wait_for(
        automation,
        f"return document.querySelector('[data-id=\"{video_id}\"] video').paused",
        "configuration focus pauses video",
    )
    automation.eval(
        "document.querySelector('[data-testid=node-configuration-dock]')?.dispatchEvent("
        "new KeyboardEvent('keydown',{key:'Escape',bubbles:true,cancelable:true}));return true"
    )
    harness.wait_for(
        automation,
        "return !document.querySelector('[data-testid=node-configuration-dock]')",
        "configuration close",
    )
    automation.eval("document.querySelector('.ticket-canvas').focus();return true")
    previous.set_deselected(automation)
    click(automation, f"[data-testid=video-play-{video_id}]")
    harness.wait_for(
        automation,
        f"return !document.querySelector('[data-id=\"{video_id}\"] video').paused",
        "video replay before toolbar focus",
    )
    automation.eval("document.querySelector('[data-testid=toolbar-add]').focus();return true")
    harness.wait_for(
        automation,
        f"return document.querySelector('[data-id=\"{video_id}\"] video').paused",
        "toolbar focus pauses video",
    )
    automation.eval("document.querySelector('.ticket-canvas').focus();return true")
    click(automation, f"[data-testid=video-play-{video_id}]")
    click(automation, f"[data-testid=audio-play-{audio_id}]")
    harness.wait_for(
        automation,
        f"return document.querySelector('[data-id=\"{video_id}\"] video').paused && "
        f"!document.querySelector('[data-id=\"{audio_id}\"] audio').paused && "
        f"document.querySelector('[data-id=\"{audio_id}\"] audio').currentTime>0",
        "audio playback after focus reset",
    )
    automation.eval(
        "document.querySelector('.react-flow__pane').dispatchEvent(new WheelEvent('wheel',{deltaX:10000,deltaY:10000,bubbles:true,cancelable:true}));return true"
    )
    harness.wait_for(
        automation,
        "return window.__players.every(player=>!player.getAttribute('src') && player.readyState===0 && player.paused===true)",
        "offscreen release",
    )
    automation.eval(
        "document.querySelector('.react-flow__pane').dispatchEvent(new WheelEvent('wheel',{deltaX:-10000,deltaY:-10000,bubbles:true,cancelable:true}));return true"
    )
    harness.wait_for(
        automation,
        "return window.__players.every(player=>Boolean(player.getAttribute('src')) && player.readyState>=1)",
        "viewport restore",
    )
    verify_browser_imports(automation, paths["video"])

    automation.eval("await window.kurobakoFlushPending();return true")
    project = automation.eval(
        "return document.querySelector('[data-testid=workspace]').dataset.projectId"
    )
    automation.eval(
        "document.querySelector('[data-testid=back-to-projects]').click();return true"
    )
    harness.wait_for(
        automation,
        f"return !!document.querySelector('[data-testid=project-card-{project}]') && "
        "window.__players.every(player=>!player.getAttribute('src') && player.readyState===0 && player.paused===true)",
        "project close release",
    )
    automation.eval(
        f"document.querySelector('[data-testid=project-card-{project}]').click();return true"
    )
    harness.wait_for(
        automation,
        "return document.querySelectorAll('.react-flow__node').length===2 && "
        "[...document.querySelectorAll('video,audio')].every(player=>Boolean(player.getAttribute('src')) && player.readyState>=1)",
        "project reopen",
    )
    wait_counts(automation, 1, 1)
    assert automation.eval(
        "return document.querySelectorAll('.react-flow__node').length===2 && "
        "document.querySelectorAll('.react-flow__edge').length===1"
    )
    capture = automation.call("capture", {"window": window})
    Path(screenshot).parent.mkdir(parents=True, exist_ok=True)
    Path(screenshot).write_bytes(base64.b64decode(capture["png"]))
    automation.menu("文件", "退出 Kurobako")
    return project, "", ""


def restart(automation, project, _name, _viewport):
    harness.wait_for(
        automation,
        f"return !!document.querySelector('[data-testid=project-card-{project}]')",
        "persisted project",
    )
    automation.eval(
        f"document.querySelector('[data-testid=project-card-{project}]').click();return true"
    )
    harness.wait_for(
        automation,
        "return document.querySelectorAll('.react-flow__node').length===2 && "
        "[...document.querySelectorAll('video,audio')].every(player=>Boolean(player.getAttribute('src')) && player.readyState>=1)",
        "restored players",
    )
    wait_counts(automation, 1, 1)
    automation.eval("await window.kurobakoFlushPending();return true")
    automation.menu("文件", "退出 Kurobako")


harness.run_flow = flow
harness.verify_restart = restart
if __name__ == "__main__":
    raise SystemExit(harness.main("ticket05"))
