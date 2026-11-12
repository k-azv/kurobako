#!/usr/bin/env python3
import importlib.util
import json
import subprocess
import base64
from pathlib import Path
spec = importlib.util.spec_from_file_location('ticket04', Path(__file__).with_name('e2e-ticket04.py'))
previous = importlib.util.module_from_spec(spec)
spec.loader.exec_module(previous)
harness = previous.harness

def flow(automation, window, _pid, screenshot):
    harness.wait_for(automation, "return !!document.querySelector('[data-testid=create-project-input]')", 'entry')
    harness.set_input(automation, 'create-project-input', 'Ticket 05')
    automation.eval("document.querySelector('[data-testid=create-project-submit]').click();return true")
    harness.wait_for(automation, "return !!document.querySelector('.ticket-canvas')", 'canvas')
    for kind, extension, source, codec, duration, extra in [
        ('video', '.mp4', 'color=size=160x90:rate=10', 'libx264', '10', []),
        ('audio', '.wav', 'sine=frequency=440:sample_rate=8000', 'pcm_s16le', '1', ['-ac', '1']),
    ]:
        path = previous.MEDIA_DIR / ('sample' + extension)
        subprocess.run(['ffmpeg', '-v', 'error', '-f', 'lavfi', '-i', source, '-t', duration, *extra, '-c', codec, str(path)], check=True)
        encoded = base64.b64encode(path.read_bytes()).decode()
        event_kind = 'drop' if kind == 'video' else 'paste'
        automation.eval(f'''const target=document.querySelector('.ticket-canvas');
        const file=new File([Uint8Array.from(atob({json.dumps(encoded)}),character=>character.charCodeAt(0))],{json.dumps(path.name)},{{type:{json.dumps('video/mp4' if kind=='video' else 'audio/wav')}}});
        const event=new Event({json.dumps(event_kind)},{{bubbles:true,cancelable:true}});
        const bounds=target.getBoundingClientRect();
        Object.defineProperties(event,{{clientX:{{value:bounds.left+300}},clientY:{{value:bounds.top+200}},{'dataTransfer' if kind=='video' else 'clipboardData'}:{{value:{{files:[file],types:['Files']}}}}}});
        if(file.type.startsWith('video/')) window.__ticket05Video=file;
        setTimeout(()=>target.dispatchEvent(event),0);return true''')
        harness.wait_for(automation, f"return !!document.querySelector('{kind}') && Boolean(document.querySelector('{kind}').getAttribute('src')) && document.querySelector('{kind}').readyState>=1", kind+' ready')
        automation.eval(f"document.querySelector('{kind}').currentTime=0.5;return true")
        harness.wait_for(automation, f"return Math.abs(document.querySelector('{kind}').currentTime-0.5)<0.1 && !document.querySelector('{kind}').seeking", 'seek')
        node_id=automation.eval(f"return document.querySelector('{kind}').closest('.react-flow__node').dataset.id")
        previous.install_native_responses(automation, {'MediaFiles.ChooseMedia': str(path)})
        before=automation.eval(f"return (await window.mygo.call('Nodes.GetNode',{json.dumps(node_id)})).current_asset_id")
        automation.eval(f"document.querySelector('[data-testid=import-{kind}-{node_id}]').click();return true")
        harness.wait_for(automation,f"return (await window.mygo.call('Nodes.GetNode',{json.dumps(node_id)})).current_asset_id!=={json.dumps(before)}",'file selection import')
        harness.wait_for(automation,f"return Boolean(document.querySelector('{kind}').getAttribute('src')) && document.querySelector('{kind}').readyState>=1",'selected media ready')
        target=previous.MEDIA_DIR / ('export'+extension)
        previous.install_native_responses(automation, {'MediaFiles.ChooseExportPath': str(target)})
        automation.eval(f"document.querySelector('[data-testid=export-{kind}-{node_id}]').click();return true")
        previous.wait_export(target,path.read_bytes())
        if kind=='video':
            ratio=automation.eval("const bounds=document.querySelector('video').getBoundingClientRect();return bounds.width/bounds.height")
            assert abs(ratio-160/90)<0.02,ratio
    previous.set_deselected(automation)
    existing=set(previous.node_ids(automation))
    automation.eval("const event=new Event('paste',{bubbles:true,cancelable:true});Object.defineProperty(event,'clipboardData',{value:{files:[window.__ticket05Video],types:['Files']}});setTimeout(()=>document.querySelector('.ticket-canvas').dispatchEvent(event),0);return true")
    harness.wait_for(automation,"return document.querySelectorAll('video').length===2",'paste-created video')
    pasted=next(iter(set(previous.node_ids(automation))-existing))
    harness.wait_for(automation,f"return Boolean(document.querySelector('[data-id=\"{pasted}\"] video').getAttribute('src')) && document.querySelector('[data-id=\"{pasted}\"] video').readyState>=1",'pasted video ready')
    automation.eval(f"await window.mygo.call('Projects.DeleteCanvasNodes',document.querySelector('[data-testid=workspace]').dataset.projectId,[{json.dumps(pasted)}]);return true")
    harness.wait_for(automation,"return document.querySelectorAll('video').length===1",'pasted node deletion')
    audio_id=automation.eval("return document.querySelector('audio').closest('.react-flow__node').dataset.id")
    video_id=automation.eval("return document.querySelector('video').closest('.react-flow__node').dataset.id")
    automation.eval(f"await window.mygo.call('Nodes.AddNodeReference',{json.dumps(audio_id)},{json.dumps(video_id)});return true")
    harness.wait_for(automation,"return document.querySelectorAll('.react-flow__edge').length===1",'audio reference')
    automation.eval("window.__players=[...document.querySelectorAll('video,audio')];return true")
    automation.eval("await Promise.all(window.__players.map(async player=>{player.muted=true;player.currentTime=0;await player.play()}));return true")
    harness.wait_for(automation,"return window.__players.length===2 && window.__players.every(player=>!player.paused && player.currentTime>0)",'video and audio playing')
    automation.eval("const pane=document.querySelector('.react-flow__pane');pane.dispatchEvent(new WheelEvent('wheel',{deltaX:10000,deltaY:10000,bubbles:true,cancelable:true}));return true")
    harness.wait_for(automation,"return window.__players.every(player=>!player.getAttribute('src') && player.readyState===0 && player.paused===true)",'offscreen release')
    automation.eval("const pane=document.querySelector('.react-flow__pane');pane.dispatchEvent(new WheelEvent('wheel',{deltaX:-10000,deltaY:-10000,bubbles:true,cancelable:true}));return true")
    harness.wait_for(automation,"return window.__players.every(player=>Boolean(player.getAttribute('src')) && player.readyState>=1)",'viewport restore')
    automation.eval("await window.kurobakoFlushPending();document.querySelector('[data-testid=back-to-projects]').click();return true")
    harness.wait_for(automation,"return !document.querySelector('.ticket-canvas') && window.__players.every(player=>!player.getAttribute('src') && player.readyState===0 && player.paused===true)",'project close release')
    automation.eval("document.querySelector('[data-testid^=project-card-]').click();return true")
    harness.wait_for(automation,"return [...document.querySelectorAll('video,audio')].length===2 && [...document.querySelectorAll('video,audio')].every(player=>Boolean(player.getAttribute('src')) && player.readyState>=1)",'project reopen')
    automation.eval("await window.kurobakoFlushPending();return true")
    capture=automation.call('capture',{'window':automation.window})
    Path(screenshot).parent.mkdir(parents=True, exist_ok=True)
    Path(screenshot).write_bytes(base64.b64decode(capture['png']))
    automation.menu('文件','退出 Kurobako')
    return '', '', ''

def restart(automation, *_args):
    harness.wait_for(automation,"return !!document.querySelector('[data-testid^=project-card-]')",'persisted project')
    automation.eval("document.querySelector('[data-testid^=project-card-]').click();return true")
    harness.wait_for(automation,"return [...document.querySelectorAll('video,audio')].length===2 && [...document.querySelectorAll('video,audio')].every(player=>Boolean(player.getAttribute('src')) && player.readyState>=1)",'restored players')
    automation.eval("await window.kurobakoFlushPending();return true")
    automation.menu('文件','退出 Kurobako')
harness.run_flow=flow
harness.verify_restart=restart
if __name__=='__main__':
    raise SystemExit(harness.main('ticket05'))
