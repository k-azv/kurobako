#!/usr/bin/env python3
import base64
import importlib.util
import json
from pathlib import Path

spec = importlib.util.spec_from_file_location('ticket04', Path(__file__).with_name('e2e-ticket04.py'))
previous = importlib.util.module_from_spec(spec)
spec.loader.exec_module(previous)
harness = previous.harness


def flow(automation, window, _pid, screenshot):
    harness.wait_for(automation, "return !!document.querySelector('[data-testid=create-project-input]')", 'entry')
    harness.set_input(automation, 'create-project-input', 'Ticket 06')
    automation.eval("document.querySelector('[data-testid=create-project-submit]').click();return true")
    harness.wait_for(automation, "return !!document.querySelector('.ticket-canvas')", 'canvas')
    paths = previous.samples()
    original = str(paths['primary'][0])
    replacement = str(paths['replacement'][0])
    automation.eval(f'''const project=document.querySelector('[data-testid=workspace]').dataset.projectId;
    const image=await window.mygo.call('Assets.ImportMediaFile',project,{json.dumps(original)});
    const source=await window.mygo.call('Projects.CreateCanvasNode',project,'image',50,150);
    await window.mygo.call('Nodes.SetNodeContent',source.node.id,image.id);
    const target=await window.mygo.call('Projects.CreateCanvasNode',project,'video',420,150);
    await window.mygo.call('Projects.CreateCanvasNode',project,'text',50,400);
    window.__ticket06={{project,source:source.node.id,target:target.node.id,asset:image.id}};return true''')
    harness.wait_for(automation, "return document.querySelectorAll('.react-flow__node').length===3", 'nodes')
    automation.eval("const node=document.querySelector('[data-id=\"'+window.__ticket06.target+'\"]');node.dispatchEvent(new MouseEvent('click',{bubbles:true}));return true")
    harness.wait_for(automation, "return !!document.querySelector('[aria-label=提示词]')", 'popover')
    automation.eval("const input=document.querySelector('[aria-label=提示词]');Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype,'value').set.call(input,'视频提示词');input.dispatchEvent(new Event('input',{bubbles:true}));return true")
    harness.wait_for(automation, "return (await window.mygo.call('Nodes.GetNodeDraft',window.__ticket06.target)).prompt==='视频提示词'", 'initial prompt save')
    automation.eval("await window.mygo.call('Nodes.AddNodeReference',window.__ticket06.source,window.__ticket06.target);return true")
    harness.wait_for(automation, "return document.querySelectorAll('[data-slot-asset]').length===1", 'live canvas reference')
    automation.eval("const input=document.querySelector('[aria-label=提示词]');Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype,'value').set.call(input,'连线后的提示词');input.dispatchEvent(new Event('input',{bubbles:true}));return true")
    harness.wait_for(automation, "return (await window.mygo.call('Nodes.GetNodeDraft',window.__ticket06.target)).prompt==='连线后的提示词'", 'connected prompt save')
    assert automation.eval("return (await window.mygo.call('Nodes.GetNode',window.__ticket06.target)).node_references.some(value=>value.source_node_id===window.__ticket06.source)")
    automation.eval("await window.mygo.call('Nodes.RemoveNodeReference',window.__ticket06.source,window.__ticket06.target);return true")
    harness.wait_for(automation, "return document.querySelectorAll('[data-slot-asset]').length===0", 'live canvas reference removal')
    def select(label, value):
        automation.eval(f"const input=document.querySelector('[aria-label={label}]');input.value={json.dumps(value)};input.dispatchEvent(new Event('change',{{bubbles:true}}));return true")
    select('输入模式', 'first-frame')
    harness.wait_for(automation, "return (await window.mygo.call('Nodes.GetNodeDraft',window.__ticket06.target)).input_mode==='first-frame'", 'mode save')
    def open_picker(tab):
        automation.eval("[...document.querySelectorAll('button')].find(button=>button.textContent==='添加参考素材').click();return true")
        automation.eval(f"[...document.querySelectorAll('[role=tab]')].find(button=>button.textContent==={json.dumps(tab)}).click();return true")
    open_picker('画布节点')
    harness.wait_for(automation, "return document.querySelector('.asset-picker').textContent.includes('primary.png')", 'canvas media')
    assert not automation.eval("return document.querySelector('.asset-picker').textContent.includes('文本')")
    automation.eval("[...document.querySelectorAll('.asset-picker button')].find(button=>button.textContent==='primary.png').click();return true")
    harness.wait_for(automation, "return !!document.querySelector('[data-slot-asset] img')", 'independent preview')
    select('模型', 'demo-video-text')
    harness.wait_for(automation, "return !!document.querySelector('.compatibility-warning')", 'compatibility')
    select('模型', 'demo-video')
    open_picker('本项目素材')
    harness.wait_for(automation, "return document.querySelector('.asset-picker').textContent.includes('primary.png')", 'project media')
    automation.eval("[...document.querySelectorAll('.asset-picker button')].find(button=>button.textContent==='primary.png').click();return true")
    harness.wait_for(automation, "return document.querySelectorAll('[data-slot-asset]').length===2", 'project selection')
    previous.install_native_responses(automation, {'MediaFiles.ChooseMedia': replacement})
    open_picker('本地上传')
    automation.eval("[...document.querySelectorAll('.asset-picker button')].find(button=>button.textContent==='选择媒体文件').click();return true")
    harness.wait_for(automation, "return document.querySelectorAll('[data-slot-asset]').length===3", 'upload selection')
    automation.eval("await window.mygo.call('Nodes.AddNodeReference',window.__ticket06.source,window.__ticket06.target);return true")
    harness.wait_for(automation, "return document.querySelectorAll('[data-slot-asset]').length===4", 'source reference')
    automation.eval(f"const state=window.__ticket06;const image=await window.mygo.call('Assets.ImportMediaFile',state.project,{json.dumps(replacement)});state.replacement=image.id;await window.mygo.call('Nodes.SetNodeContent',state.source,image.id);return true")
    harness.wait_for(automation, "return document.querySelectorAll('[data-slot-asset]')[3]?.dataset.slotAsset===window.__ticket06.replacement", 'live source replacement')
    automation.eval("await window.mygo.call('Projects.DeleteCanvasNodes',window.__ticket06.project,[window.__ticket06.source]);return true")
    harness.wait_for(automation, "return document.querySelectorAll('[data-slot-asset]').length===3", 'live source deletion')
    assert automation.eval("const state=window.__ticket06;const draft=await window.mygo.call('Nodes.GetNodeDraft',state.target);const node=await window.mygo.call('Nodes.GetNode',state.target);return draft.references[0].asset_id===state.asset&&node.node_references.length===0")
    select('时长', '10')
    harness.wait_for(automation, "return (await window.mygo.call('Nodes.GetNodeDraft',window.__ticket06.target)).params.duration==='10'", 'parameter')
    automation.eval("document.querySelector('[aria-label=时长]').dispatchEvent(new KeyboardEvent('keydown',{key:'z',ctrlKey:true,bubbles:true,cancelable:true}));return true")
    harness.wait_for(automation, "return (await window.mygo.call('Nodes.GetNodeDraft',window.__ticket06.target)).params.duration==='5'", 'draft undo')
    automation.eval("await window.kurobakoFlushPending();window.__expectedDraft=await window.mygo.call('Nodes.GetNodeDraft',window.__ticket06.target);document.querySelector('[data-testid=back-to-projects]').click();return true")
    harness.wait_for(automation, "return !!document.querySelector('[data-testid^=project-card-]')", 'project close')
    automation.eval("document.querySelector('[data-testid^=project-card-]').click();return true")
    harness.wait_for(automation, "return !!document.querySelector('.ticket-canvas')", 'project reopen')
    actual = automation.eval("return await window.mygo.call('Nodes.GetNodeDraft',window.__ticket06.target)")
    expected = automation.eval("return window.__expectedDraft")
    assert actual == expected, (actual, expected)
    automation.eval("document.querySelector('[data-id=\"'+window.__ticket06.target+'\"]').dispatchEvent(new MouseEvent('click',{bubbles:true}));return true")
    harness.wait_for(automation, "return document.querySelectorAll('[data-slot-asset] img').length===3 && document.querySelector('[aria-label=模型]').selectedOptions[0]?.textContent==='演示视频配置'", 'restored preview')
    capture = automation.call('capture', {'window': automation.window})
    Path(screenshot).parent.mkdir(parents=True, exist_ok=True)
    Path(screenshot).write_bytes(base64.b64decode(capture['png']))
    project = automation.eval("return window.__ticket06.project")
    target = automation.eval("return window.__ticket06.target")
    expected = automation.eval("return window.__expectedDraft")
    automation.menu('文件', '退出 Kurobako')
    return project, target, expected


def restart(automation, project, target, expected):
    harness.wait_for(automation, f"return !!document.querySelector('[data-testid=project-card-{project}]')", 'restart')
    automation.eval(f"document.querySelector('[data-testid=project-card-{project}]').click();return true")
    harness.wait_for(automation, "return !!document.querySelector('.ticket-canvas')", 'reopened project')
    actual = automation.eval(f"return await window.mygo.call('Nodes.GetNodeDraft',{json.dumps(target)})")
    for field in ('prompt', 'model_id', 'input_mode', 'params'):
        assert actual[field] == expected[field], (field, actual[field], expected[field])
    slot_fields = ('kind', 'source_node_id', 'asset_id', 'role')
    actual_slots = [{field: slot.get(field) for field in slot_fields} for slot in actual['references']]
    expected_slots = [{field: slot.get(field) for field in slot_fields} for slot in expected['references']]
    assert actual_slots == expected_slots, (actual_slots, expected_slots)
    automation.menu('文件', '退出 Kurobako')


harness.run_flow = flow
harness.verify_restart = restart
if __name__ == '__main__':
    raise SystemExit(harness.main('ticket06'))
