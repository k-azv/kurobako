#!/usr/bin/env python3
"""Slice 1 真实桌面集成回归，复用前序 Ticket 的验收流程"""
import base64
import importlib.util
import json
import subprocess
import sys
from pathlib import Path

spec = importlib.util.spec_from_file_location('ticket04', Path(__file__).with_name('e2e-ticket04.py'))
previous = importlib.util.module_from_spec(spec)
spec.loader.exec_module(previous)
harness = previous.harness


def click_at(automation, selector, fraction=0.5, detail=1, point=None):
    if point is None:
        point = automation.eval(f"const r=document.querySelector({json.dumps(selector)}).getBoundingClientRect();return [r.left+r.width*{fraction},r.top+r.height/2]")
    automation.eval(f"""const [x,y]={json.dumps(point)};
    const target=document.elementFromPoint(x,y);
    if (!target || !target.closest({json.dumps(selector)})) throw new Error('Click target obscured: '+{json.dumps(selector)});
    const options={{bubbles:true,cancelable:true,clientX:x,clientY:y,detail:{detail},button:0}};
    target.dispatchEvent(new PointerEvent('pointerdown',{{...options,pointerId:1,pointerType:'mouse',buttons:1}}));
    target.dispatchEvent(new MouseEvent('mousedown',{{...options,buttons:1}}));
    target.dispatchEvent(new PointerEvent('pointerup',{{...options,pointerId:1,pointerType:'mouse'}}));
    target.dispatchEvent(new MouseEvent('mouseup',options));
    target.dispatchEvent(new MouseEvent('click',options));
    return true""")
    return point


def flow(automation, window, _pid, screenshot):
    harness.wait_for(automation, "return !!document.querySelector('[data-testid=create-project-input]')", 'entry')
    harness.set_input(automation, 'create-project-input', 'Ticket 07')
    automation.eval("document.querySelector('[data-testid=create-project-submit]').click();return true")
    harness.wait_for(automation, "return !!document.querySelector('.ticket-canvas')", 'canvas')
    harness.set_input(automation, 'project-name', 'Slice 1 集成回归')
    automation.eval("document.querySelector('[data-testid=project-name]').blur();return true")
    harness.wait_for(automation, "return (await window.mygo.call('Projects.GetProject',document.querySelector('[data-testid=workspace]').dataset.projectId)).name==='Slice 1 集成回归'", 'project rename')
    automation.eval("await window.kurobakoFlushPending();document.querySelector('[data-testid=back-to-projects]').click();return true")
    harness.wait_for(automation, "return !!document.querySelector('[data-testid^=project-card-]')", 'project list')
    automation.eval("document.querySelector('[data-testid^=project-card-]').click();return true")
    harness.wait_for(automation, "return document.querySelector('[data-testid=project-name]')?.value==='Slice 1 集成回归'", 'reopen named project')
    image = previous.samples()['primary'][0]
    sources = [('image', image)]
    for kind, extension, source, codec in [('video', '.mp4', 'color=size=160x90:rate=10', 'libx264'), ('audio', '.wav', 'sine=frequency=440', 'pcm_s16le')]:
        path = previous.MEDIA_DIR / ('viewer' + extension)
        subprocess.run(['ffmpeg', '-v', 'error', '-f', 'lavfi', '-i', source, '-t', '10', '-c', codec, str(path)], check=True)
        sources.append((kind, path))
    automation.eval("window.__viewerNodes={};return true")
    for index, (kind, path) in enumerate(sources):
        automation.eval(f'''const project=document.querySelector('[data-testid=workspace]').dataset.projectId;
        const asset=await window.mygo.call('Assets.ImportMediaFile',project,{json.dumps(str(path))});
        const record=await window.mygo.call('Projects.CreateCanvasNode',project,{json.dumps(kind)},{40+index*320},150);
        await window.mygo.call('Nodes.SetNodeContent',record.node.id,asset.id);
        window.__viewerNodes[{json.dumps(kind)}]={{id:record.node.id,asset}};return true''')
    harness.wait_for(automation, "return document.querySelectorAll('.react-flow__node').length===3", 'media nodes')
    automation.eval("""const project=document.querySelector('[data-testid=workspace]').dataset.projectId;
    const text=await window.mygo.call('Projects.CreateCanvasNode',project,'text',40,430);
    await window.mygo.call('Nodes.UpdateTextNodeBody',text.node.id,'Slice 1 视频参考文本');
    for(const source of [text.node.id,window.__viewerNodes.image.id,window.__viewerNodes.audio.id]) {
      await window.mygo.call('Nodes.AddNodeReference',source,window.__viewerNodes.video.id);
    }
    return true""")
    harness.wait_for(automation, "return document.querySelectorAll('.react-flow__edge').length===3", 'text image audio references to video')
    for kind, path in sources:
        selector = f'.{kind}-node'
        harness.wait_for(automation, f"return !!document.querySelector('{selector}')", kind)
        if kind != 'image':
            harness.wait_for(automation, f"return Boolean(document.querySelector('{selector} {kind}').getAttribute('src')) && document.querySelector('{selector} {kind}').readyState>=1", 'stream ready')
            controls = f'{selector} .media-playback-controls'
            automation.eval(f"document.querySelector('{selector} {kind}').muted=true;return true")
            click_at(automation, controls+' button')
            harness.wait_for(automation, f"return !document.querySelector('{selector} {kind}').paused && document.querySelector('{selector} {kind}').currentTime>0", 'playing')
            assert not automation.eval("return !!document.querySelector('.node-configuration')")
            click_at(automation, controls+' button')
            harness.wait_for(automation, f"return document.querySelector('{selector} {kind}').paused", 'paused')
            click_at(automation, controls+' input', fraction=0.4)
            harness.wait_for(automation, f"return !document.querySelector('{selector} {kind}').seeking && Math.abs(document.querySelector('{selector} {kind}').currentTime-4)<0.3", 'seek')
            # 等待配置单击延迟后再检查冒泡结果
            automation.eval("await new Promise(resolve=>setTimeout(resolve,400));return true")
            assert not automation.eval("return !!document.querySelector('.node-configuration')")
        before = automation.eval(f"const bounds=document.querySelector('{selector}').getBoundingClientRect();return [bounds.width,bounds.height]")
        point = click_at(automation, selector+" header")
        harness.wait_for(automation, "return !!document.querySelector('[aria-label=提示词]')", 'configuration')
        assert automation.eval(f"const bounds=document.querySelector('{selector}').getBoundingClientRect();return [bounds.width,bounds.height]") == before
        assert automation.eval(f"return document.querySelector('.node-configuration').getBoundingClientRect().left >= document.querySelector('.flow-canvas').getBoundingClientRect().right")
        click_at(automation, selector+" header", detail=2, point=point)
        harness.wait_for(automation, "return !!document.querySelector('[aria-label=媒体查看器]')", 'viewer')
        assert not automation.eval("return !!document.querySelector('[aria-label=提示词]')")
        assert automation.eval("return document.querySelector('.media-viewer').getBoundingClientRect().width>700")
        assert automation.eval(f'''const viewer=document.querySelector('[aria-label=媒体查看器]');const asset=window.__viewerNodes.{kind}.asset;
        return [asset.name,asset.id,asset.kind,asset.mime_type,String(asset.size_bytes),String(asset.duration_ms),asset.width+' × '+asset.height].every(value=>viewer.textContent.includes(value))''')
        if kind == 'image':
            harness.wait_for(automation, "return document.querySelector('.media-viewer img').naturalWidth===7", 'full image')
        else:
            harness.wait_for(automation, f"return Boolean(document.querySelector('.media-viewer {kind}').getAttribute('src')) && document.querySelector('.media-viewer {kind}').readyState>=1", 'viewer stream')
            automation.eval(f"const player=document.querySelector('.media-viewer {kind}');player.muted=true;await player.play();player.currentTime=5;window.__viewerPlayer=player;return true")
            harness.wait_for(automation, "return !window.__viewerPlayer.seeking && window.__viewerPlayer.currentTime>=5", 'viewer seek')
            automation.eval("document.querySelector('.react-flow__pane').dispatchEvent(new WheelEvent('wheel',{deltaX:10000,deltaY:10000,bubbles:true,cancelable:true}));return true")
            harness.wait_for(automation, f"return document.querySelector('{selector}').getBoundingClientRect().right<0", 'node outside viewport')
            harness.wait_for(automation, f"return [document.querySelector('{selector} {kind}'),window.__viewerPlayer].every(el=>Boolean(el.getAttribute('src')) && el.readyState>=1)", 'active viewer retains stream')
        target = previous.MEDIA_DIR / ('export-' + path.name)
        previous.install_native_responses(automation, {'MediaFiles.ChooseExportPath': str(target)})
        automation.eval("document.querySelector('.media-viewer [aria-label=另存为]').click();return true")
        previous.wait_export(target, path.read_bytes())
        if kind == 'audio':
            capture = automation.call('capture', {'window': window})
            Path(screenshot).parent.mkdir(parents=True, exist_ok=True)
            Path(screenshot).write_bytes(base64.b64decode(capture['png']))
        automation.eval("document.querySelector('.media-viewer [aria-label=关闭]').click();return true")
        harness.wait_for(automation, "return !document.querySelector('.media-viewer')", 'close')
        if kind != 'image':
            harness.wait_for(automation, f"return [document.querySelector('{selector} {kind}'),window.__viewerPlayer].every(el=>!el.getAttribute('src') && el.readyState===0 && el.paused===true)", 'release after close')
            automation.eval("document.querySelector('.react-flow__pane').dispatchEvent(new WheelEvent('wheel',{deltaX:-10000,deltaY:-10000,bubbles:true,cancelable:true}));return true")
            harness.wait_for(automation, f"return Boolean(document.querySelector('{selector} {kind}').getAttribute('src')) && document.querySelector('{selector} {kind}').readyState>=1", 'restore viewport')
        assert automation.eval(f"const bounds=document.querySelector('{selector}').getBoundingClientRect();return [bounds.width,bounds.height]") == before
    point = click_at(automation, '.image-node header')
    click_at(automation, '.image-node header', detail=2, point=point)
    harness.wait_for(automation, "return !!document.querySelector('.media-viewer')", 'fast double click')
    automation.eval("await new Promise(resolve=>setTimeout(resolve,400));return true")
    assert not automation.eval("return !!document.querySelector('.node-configuration')")
    automation.eval("document.querySelector('.media-viewer [aria-label=关闭]').click();return true")
    automation.eval("await window.kurobakoFlushPending();return true")
    project = automation.eval("return document.querySelector('[data-testid=workspace]').dataset.projectId")
    snapshot = automation.eval(f"return await window.mygo.call('Projects.GetCanvas',{json.dumps(project)})")
    automation.menu('文件', '退出 Kurobako')
    return project, 'Ticket 07', snapshot


def restart(automation, project, _name, snapshot):
    harness.wait_for(automation, f"return !!document.querySelector('[data-testid=project-card-{project}]')", 'restart')
    automation.eval(f"document.querySelector('[data-testid=project-card-{project}]').click();return true")
    harness.wait_for(automation, "return document.querySelectorAll('.react-flow__node').length===4 && [...document.querySelectorAll('video,audio')].every(player=>Boolean(player.getAttribute('src')) && player.readyState>=1)", 'restored media')
    actual = automation.eval(f"return await window.mygo.call('Projects.GetCanvas',{json.dumps(project)})")
    for canvas in (actual, snapshot):
        for record in canvas["nodes"]:
            if record["node"].get("media"):
                record["node"]["media"].pop("media_url", None)
            for reference in record["node"].get("node_references", []):
                if reference.get("media"):
                    reference["media"].pop("media_url", None)
    assert actual == snapshot, (actual, snapshot)
    automation.menu('文件', '退出 Kurobako')


harness.run_flow = flow
harness.verify_restart = restart


def run_children(app, headed):
    for ticket in ('02', '03', '04', '05', '06'):
        command = [sys.executable, str(Path(__file__).with_name(f'e2e-ticket{ticket}.py')), str(app)]
        if headed:
            command.append('--headed')
        subprocess.run(command, check=True)


if __name__ == '__main__':
    raise SystemExit(harness.main('ticket07', after_run=run_children))
