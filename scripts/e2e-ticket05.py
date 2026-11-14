#!/usr/bin/env python3
import base64
import importlib.util
import json
import re
import subprocess
import time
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
    expected = ",".join(
        f"{json.dumps(node_id)}:{count}"
        for node_id, count in references.items()
    )
    harness.wait_for(
        automation,
        f"""
        const expected={{{expected}}};
        for(const [nodeID,count] of Object.entries(expected)){{
          const record=await window.mygo.call('Nodes.GetNode',nodeID);
          if(record.node_references.length!==count)return false;
        }}
        return document.querySelectorAll('.react-flow__edge').length==={edges}
        """,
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


def verify_browser_imports(automation, video_path: Path, video_id: str):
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
    wait_counts(automation, 1, {video_id: 1})


def move_node_to_screen(automation, node_id, left, top):
    bounds = automation.eval(
        f"const rect=document.querySelector("
        f"'[data-id=\"{node_id}\"]').getBoundingClientRect();"
        "return {left:rect.left,top:rect.top}"
    )
    ticket02.drag_node(
        automation,
        node_id,
        left - bounds["left"],
        top - bounds["top"],
    )
    automation.eval("await window.kurobakoFlushPending();return true")


def prepare_scene_canvas(automation, audio_id, video_id):
    scene_image = import_media(
        automation,
        previous.samples()["primary"][0],
        3,
    )
    before = set(previous.node_ids(automation))
    ticket02.add_node(automation, "image")
    harness.wait_for(
        automation,
        "return document.querySelectorAll('.react-flow__node').length===4",
        "scene empty media node",
    )
    scene_empty = next(
        node_id for node_id in previous.node_ids(automation) if node_id not in before
    )
    before = set(previous.node_ids(automation))
    ticket02.add_node(automation, "text")
    harness.wait_for(
        automation,
        "return document.querySelectorAll('.react-flow__node').length===5",
        "scene text node",
    )
    scene_text = next(
        node_id for node_id in previous.node_ids(automation) if node_id not in before
    )
    click(automation, "[data-testid=zoom-fit]")
    time.sleep(0.4)
    for node_id, left, top in (
        (scene_text, 120, 165),
        (scene_image, 470, 165),
        (video_id, 820, 165),
        (scene_empty, 470, 440),
        (audio_id, 820, 450),
    ):
        move_node_to_screen(automation, node_id, left, top)
    previous.set_deselected(automation)
    for node_id in (audio_id, video_id):
        selector = (
            f"[data-testid=audio-play-{node_id}]"
            if node_id == audio_id
            else f"[data-testid=video-play-{node_id}]"
        )
        if not automation.eval(
            f"return document.querySelector('{selector}')"
            f"?.getAttribute('aria-label')==='暂停音频' || "
            f"document.querySelector('{selector}')"
            f"?.getAttribute('aria-label')==='暂停视频'"
        ):
            continue
        click(automation, selector)
    harness.wait_for(
        automation,
        f"return document.querySelector("
        f"'[data-id=\"{audio_id}\"] .audio-node-card') && "
        "parseFloat(getComputedStyle(document.querySelector("
        f"'[data-id=\"{audio_id}\"] .audio-node-card')).height)<65 && "
        f"document.querySelector('[data-id=\"{video_id}\"] video').paused && "
        f"document.querySelector('[data-id=\"{audio_id}\"] audio').paused && "
        f"!document.querySelector('[data-testid=video-scrubber-{video_id}]')",
        "scene media idle",
    )
    harness.capture_scene(
        automation,
        automation.window,
        "kurobako-scene-02-canvas-nodes.png",
    )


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

    harness.create_project(automation, "Ticket 05")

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
    harness.wait_for(
        automation,
        f"return !!document.querySelector('[data-testid=video-scrubber-{video_id}]')",
        "video scrubber visible while playing",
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
        f"return !document.querySelector('[data-testid=video-scrubber-{video_id}]')",
        "video scrubber hidden while paused",
    )

    audio_indicator = automation.eval(
        f"""
        const indicator=document.querySelector('[data-testid="audio-waveform-{audio_id}"]');
        if(!indicator)return null;
        const bars=[...indicator.querySelectorAll('span')];
        return {{
          count:bars.length,
          heights:bars.map(bar=>parseFloat(getComputedStyle(bar).height)),
          colors:bars.map(bar=>getComputedStyle(bar).backgroundColor),
          playing:indicator.classList.contains('playing'),
          animation:bars.map(bar=>getComputedStyle(bar).animationName),
          scrubbers:document.querySelectorAll(
            '[data-id="{audio_id}"] .audio-scrubber-row .media-scrubber'
          ).length,
          legacyCanvas:!!document.querySelector(
            '[data-id="{audio_id}"] .audio-waveform-canvas'
          ),
          legacyWaveform:!!document.querySelector(
            '[data-testid="waveform-{audio_id}"]'
          ),
        }}
        """
    )
    assert audio_indicator is not None, audio_indicator
    assert audio_indicator["count"] == 5, audio_indicator
    assert audio_indicator["heights"] == [7, 14, 18, 11, 15], audio_indicator
    assert all(
        color == "rgb(244, 246, 250)"
        for color in audio_indicator["colors"]
    ), audio_indicator
    assert not audio_indicator["playing"], audio_indicator
    assert all(
        animation == "none" for animation in audio_indicator["animation"]
    ), audio_indicator
    assert audio_indicator["scrubbers"] == 1, audio_indicator
    assert not audio_indicator["legacyCanvas"], audio_indicator
    assert not audio_indicator["legacyWaveform"], audio_indicator
    silent_audio = automation.eval(
        f"""
        const node=document.querySelector('[data-id="{audio_id}"]');
        const card=node.querySelector('.audio-node-card');
        const handle=node.querySelector('.react-flow__handle-right');
        const leftHandle=node.querySelector('.react-flow__handle-left');
        const nodeBounds=node.getBoundingClientRect();
        const cardBounds=card.getBoundingClientRect();
        const handleBounds=handle.getBoundingClientRect();
        const leftBounds=leftHandle.getBoundingClientRect();
        return {{
          width:parseFloat(getComputedStyle(card).width),
          height:parseFloat(getComputedStyle(card).height),
          boundsWidth:cardBounds.width,
          boundsHeight:cardBounds.height,
          rightOffset:handleBounds.top+handleBounds.height/2-nodeBounds.top,
          leftOffset:leftBounds.top+leftBounds.height/2-nodeBounds.top,
          nodeHeight:nodeBounds.height,
        }}
        """
    )
    assert abs(silent_audio["width"] - 224) < 1, silent_audio
    assert abs(silent_audio["height"] - 64) < 1, silent_audio
    assert abs(
        silent_audio["rightOffset"] - silent_audio["nodeHeight"] / 2
    ) < 1, silent_audio
    assert abs(
        silent_audio["leftOffset"] - silent_audio["nodeHeight"] / 2
    ) < 1, silent_audio
    assert abs(silent_audio["rightOffset"] - silent_audio["leftOffset"]) < 0.5, (
        silent_audio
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
        f"""const indicator=document.querySelector(
          '[data-testid="audio-waveform-{audio_id}"]'
        );
        return !!indicator && indicator.classList.contains('playing') &&
          [...indicator.querySelectorAll('span')].every(
            bar=>getComputedStyle(bar).animationName==='waveBounce'
          )""",
        "audio indicator animation",
    )
    harness.wait_for(
        automation,
        f"const card=document.querySelector("
        f"'[data-id=\"{audio_id}\"] .audio-node-card');"
        "const height=parseFloat(getComputedStyle(card).height);"
        "return height>86 && height<90",
        "audio expanded height",
    )
    expanded_audio = automation.eval(
        f"""
        const node=document.querySelector('[data-id="{audio_id}"]');
        const card=node.querySelector('.audio-node-card');
        const handle=node.querySelector('.react-flow__handle-right');
        const leftHandle=node.querySelector('.react-flow__handle-left');
        const nodeBounds=node.getBoundingClientRect();
        const cardBounds=card.getBoundingClientRect();
        const handleBounds=handle.getBoundingClientRect();
        const leftBounds=leftHandle.getBoundingClientRect();
        return {{
          height:parseFloat(getComputedStyle(card).height),
          boundsHeight:cardBounds.height,
          rightOffset:handleBounds.top+handleBounds.height/2-nodeBounds.top,
          leftOffset:leftBounds.top+leftBounds.height/2-nodeBounds.top,
          nodeHeight:nodeBounds.height,
        }}
        """
    )
    assert expanded_audio["height"] > 86, expanded_audio
    assert abs(
        expanded_audio["rightOffset"] - expanded_audio["nodeHeight"] / 2
    ) < 1, expanded_audio
    assert abs(
        expanded_audio["leftOffset"] - expanded_audio["nodeHeight"] / 2
    ) < 1, expanded_audio
    assert abs(
        expanded_audio["rightOffset"] - expanded_audio["leftOffset"]
    ) < 0.5, expanded_audio
    click_at(
        automation,
        f'[data-testid="audio-scrubber-{audio_id}"] [role=slider]',
        0.5,
    )
    harness.wait_for(
        automation,
        f"const audio=document.querySelector('[data-id=\"{audio_id}\"] audio');"
        "return !audio.seeking && Math.abs(audio.currentTime-1)<0.3",
        "audio progress click seek",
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
        f"""const indicator=document.querySelector(
          '[data-testid="audio-waveform-{audio_id}"]'
        );
        return !!indicator && !indicator.classList.contains('playing') &&
          [...indicator.querySelectorAll('span')].every(
            bar=>getComputedStyle(bar).animationName==='none'
          )""",
        "audio indicator still after pause",
    )
    harness.wait_for(
        automation,
        f"return parseFloat(getComputedStyle(document.querySelector("
        f"'[data-id=\"{audio_id}\"] .audio-node-card')).height)<65",
        "audio collapse",
    )
    harness.wait_for(
        automation,
        f"""
        const node=document.querySelector('[data-id="{audio_id}"]');
        const handle=node.querySelector('.react-flow__handle-right');
        const nodeBounds=node.getBoundingClientRect(),handleBounds=handle.getBoundingClientRect();
        return Math.abs(handleBounds.top+handleBounds.height/2-nodeBounds.top-{silent_audio["rightOffset"]})<1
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
    wait_counts(automation, 1, {video_id: 1})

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
    automation.eval(
        f"const audio=document.querySelector('[data-id=\"{audio_id}\"] audio');"
        "audio.loop=true;audio.currentTime=0;return true"
    )
    click(automation, f"[data-testid=video-play-{video_id}]")
    click(automation, f"[data-testid=audio-play-{audio_id}]")
    harness.wait_for(
        automation,
        f"return document.querySelector('[data-id=\"{video_id}\"] video').paused && "
        f"!document.querySelector('[data-id=\"{audio_id}\"] audio').paused && "
        f"document.querySelector('[data-id=\"{audio_id}\"] audio').currentTime>0 && "
        f"!document.querySelector("
        f"'[data-id=\"{video_id}\"] .media-inline-error')",
        "audio playback after focus reset",
    )
    harness.wait_for(
        automation,
        f"const card=document.querySelector("
        f"'[data-id=\"{audio_id}\"] .audio-node-card');"
        "const height=parseFloat(getComputedStyle(card).height);"
        "return height>86 && height<90 && "
        "document.querySelectorAll('.react-flow__edge').length===1",
        "audio playback scene",
    )
    audio_status = automation.eval(
        f"""
        const node=document.querySelector('[data-id="{audio_id}"]');
        const elapsed=node.querySelector('.audio-elapsed')?.textContent.trim()??'';
        const duration=node.querySelector('.audio-node-meta small')
          ?.textContent.trim()??'';
        return {{
          elapsed,
          duration,
          scrubbers:node.querySelectorAll(
            '.audio-scrubber-row .media-scrubber'
          ).length,
          timestamps:node.querySelectorAll('.media-scrubber-time').length,
        }}
        """
    )
    assert re.fullmatch(r"\d{2}:\d{2}\.\d", audio_status["elapsed"]), audio_status
    assert re.fullmatch(r"\d{2}:\d{2}\.\d", audio_status["duration"]), audio_status
    assert audio_status["scrubbers"] == 1, audio_status
    assert audio_status["timestamps"] == 0, audio_status
    harness.capture_scene(
        automation,
        automation.window,
        "kurobako-scene-03-audio-playing.png",
    )
    automation.eval(
        f"const audio=document.querySelector('[data-id=\"{audio_id}\"] audio');"
        "audio.loop=false;return true"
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
    verify_browser_imports(automation, paths["video"], video_id)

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
    wait_counts(automation, 1, {video_id: 1})
    assert automation.eval(
        "return document.querySelectorAll('.react-flow__node').length===2 && "
        "document.querySelectorAll('.react-flow__edge').length===1"
    )
    prepare_scene_canvas(automation, audio_id, video_id)

    automation.eval("await window.kurobakoFlushPending();return true")
    automation.eval(
        "document.querySelector('[data-testid=back-to-projects]').click();return true"
    )
    harness.wait_for(
        automation,
        f"""
        const card=document.querySelector('[data-testid=project-card-{project}]');
        const cover=card?.querySelector('.project-card-cover');
        if(!card||!cover)return false;
        const bounds=cover.getBoundingClientRect();
        const loaded=cover.tagName==='VIDEO'
          ? cover.readyState>=1
          : cover.complete&&cover.naturalWidth>0;
        return loaded && bounds.height>0 &&
          Math.abs(bounds.width/bounds.height-16/9)<0.03 &&
          /\\d+ 节点 · \\d+ 素材/.test(
            card.querySelector('.project-card-meta')?.textContent??''
          );
        """,
        "project cover card",
    )
    harness.capture_scene(
        automation,
        window,
        "kurobako-scene-01-projects.png",
    )
    automation.eval(
        f"document.querySelector('[data-testid=project-card-{project}]').click();"
        "return true"
    )
    harness.wait_for(
        automation,
        "return document.querySelectorAll('.react-flow__node').length===5",
        "scene project reopen",
    )
    harness.capture_window(automation, window, Path(screenshot))
    automation.menu("文件", "退出 Kurobako")
    return project, "", 5


def restart(automation, project, _name, expected_nodes):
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
        f"return document.querySelectorAll('.react-flow__node').length==={expected_nodes} && "
        "[...document.querySelectorAll('video,audio')].every(player=>Boolean(player.getAttribute('src')) && player.readyState>=1)",
        "restored players",
    )
    target_id = automation.eval(
        "const canvas=await window.mygo.call('Projects.GetCanvas',"
        f"{json.dumps(project)});"
        "return canvas.nodes.find(entry=>entry.node.node_references.length>0)"
        "?.node.id??''"
    )
    assert target_id, "restored project has no referenced node"
    wait_counts(automation, 1, {target_id: 1})
    automation.eval("await window.kurobakoFlushPending();return true")
    automation.menu("文件", "退出 Kurobako")


harness.run_flow = flow
harness.verify_restart = restart
if __name__ == "__main__":
    raise SystemExit(harness.main("ticket05"))
