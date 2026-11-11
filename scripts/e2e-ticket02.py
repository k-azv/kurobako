#!/usr/bin/env python3
import importlib.util
import json
import base64
import sys
from pathlib import Path
spec = importlib.util.spec_from_file_location('ticket01', Path(__file__).with_name('e2e-ticket01.py'))
h = importlib.util.module_from_spec(spec)
spec.loader.exec_module(h)

def flow(a, window, pid, screenshot):
    h.wait_for(a, "return !!document.querySelector('[data-testid=create-project-input]')", 'entry')
    h.set_input(a, 'create-project-input', 'Ticket 02')
    a.eval("document.querySelector('[data-testid=create-project-submit]').click(); return true")
    h.wait_for(a, "return !!document.querySelector('.ticket-canvas')", 'canvas')
    project = a.eval("return document.querySelector('[data-testid=workspace]').dataset.projectId")
    for kind in ['text', 'image', 'video', 'audio']:
        a.eval(f"document.querySelector('[data-testid=add-{kind}]').click(); return true")
    h.wait_for(a, "return document.querySelectorAll('.react-flow__node').length === 4", 'four nodes')
    for index,kind in enumerate(['text','image','video','audio']):
        a.eval("const p=document.querySelector('.react-flow__pane');p.dispatchEvent(new MouseEvent('contextmenu',{bubbles:true,cancelable:true,clientX:500,clientY:350}));return true")
        h.wait_for(a, f"return !!document.querySelector('[data-testid=context-add-{kind}]')", 'context menu')
        a.eval(f"document.querySelector('[data-testid=context-add-{kind}]').click();return true")
        h.wait_for(a, f"return document.querySelectorAll('.react-flow__node').length === {5+index}", 'context node')
    a.eval("const t=document.querySelector('textarea');t.focus();Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype,'value').set.call(t,'剧本初稿');t.dispatchEvent(new Event('input',{bubbles:true}));return true")
    a.eval("await window.kurobakoFlushPending();return true")
    a.eval("const t=document.querySelector('textarea');Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype,'value').set.call(t,'剧本修订');t.dispatchEvent(new Event('input',{bubbles:true}));return true")
    a.eval("document.querySelector('textarea').dispatchEvent(new KeyboardEvent('keydown',{key:'z',ctrlKey:true,bubbles:true}));return true")
    h.wait_for(a, "return document.querySelector('textarea').value === '剧本初稿'", 'text undo')
    for count in [7,6,5,4]:
        a.eval("const c=document.querySelector('.ticket-canvas');c.focus();c.dispatchEvent(new KeyboardEvent('keydown',{key:'z',ctrlKey:true,bubbles:true}));return true")
        h.wait_for(a, f"return document.querySelectorAll('.react-flow__node').length === {count}", 'canvas undo creation')
    a.eval("await window.kurobakoFlushPending();return true")
    a.eval(f"""
    const project={json.dumps(project)};
    const canvas=await window.mygo.call('Projects.GetCanvas',project);
    const created=await window.mygo.call('Nodes.CreateNode',project,'text');
    const text=await window.mygo.call('Nodes.UpdateTextNodeBody',created.id,'原始正文');
    const original=text.current_asset_id;
    const solo=await window.mygo.call('Nodes.UpdateTextNodeBody',text.id,'独占修订');
    if(solo.current_asset_id!==original)throw Error('exclusive edit changed identity');
    const shared=await window.mygo.call('Nodes.CreateNode',project,'text');
    await window.mygo.call('Nodes.SetNodeContent',shared.id,original);
    const split=await window.mygo.call('Nodes.UpdateTextNodeBody',text.id,'分离修订');
    const old=await window.mygo.call('Assets.GetAsset',original);
    if(split.current_asset_id===original||old.text_body!=='独占修订')throw Error('copy on write failed');
    let locked=false;
    try{{await window.mygo.call('Nodes.ChangeNodeType',text.id,'image')}}catch(e){{locked=true}}
    if(!locked)throw Error('type changed after content');
    await window.mygo.call('Nodes.DeleteNode',shared.id);
    await window.mygo.call('Nodes.DeleteNode',text.id);
    return true;
    """)
    # Select two nodes with the same modifier used by the desktop canvas
    a.eval("""
    const ns=[...document.querySelectorAll('.react-flow__node')];
    for(const el of ns.slice(0,2)){
      const r=el.getBoundingClientRect();
      el.dispatchEvent(new MouseEvent('click',{bubbles:true,ctrlKey:true,clientX:r.x+10,clientY:r.y+10}));
    }
    return true;
    """)
    h.wait_for(a,"return document.querySelectorAll('.react-flow__node.selected').length === 2",'modifier selection')
    a.eval("""
    const el=document.querySelector('.react-flow__node.selected');const r=el.getBoundingClientRect();
    const base={bubbles:true,cancelable:true,view:window,button:0,buttons:1};
    el.dispatchEvent(new MouseEvent('mousedown',{...base,clientX:r.x+20,clientY:r.y+20}));
    window.dispatchEvent(new MouseEvent('mousemove',{...base,clientX:r.x+40,clientY:r.y+40}));
    window.dispatchEvent(new MouseEvent('mousemove',{...base,clientX:r.x+100,clientY:r.y+80}));
    window.dispatchEvent(new MouseEvent('mouseup',{...base,clientX:r.x+100,clientY:r.y+80,buttons:0}));
    return true;
    """)
    a.eval("await window.kurobakoFlushPending();return true")
    moved=a.eval(f"return await window.mygo.call('Projects.GetCanvas',{json.dumps(project)})")
    assert moved['nodes'][0]['x'] == 160, moved
    assert moved['nodes'][1]['x'] == 480, moved
    a.eval("const c=document.querySelector('.ticket-canvas');c.focus();c.dispatchEvent(new KeyboardEvent('keydown',{key:'Delete',bubbles:true}));return true")
    h.wait_for(a,"return document.querySelectorAll('.react-flow__node').length === 2",'delete selection')
    a.eval("document.querySelector('.ticket-canvas').dispatchEvent(new KeyboardEvent('keydown',{key:'z',ctrlKey:true,bubbles:true}));return true")
    h.wait_for(a,"return document.querySelectorAll('.react-flow__node').length === 4",'undo deletion')
    a.eval("await window.kurobakoFlushPending();return true")
    snapshot = a.eval(f"return await window.mygo.call('Projects.GetCanvas',{json.dumps(project)})")
    text_id = next(layout for layout in snapshot['nodes'] if layout['node']['type']=='text')['node']['id']
    assert all(layout['node']['text_body'] == '' for layout in snapshot['nodes'])
    detail = a.eval(f"return await window.mygo.call('Nodes.GetNode',{json.dumps(text_id)})")
    assert detail['text_body'] == '剧本初稿'
    a.eval("document.querySelector('[data-testid=zoom-in]').click();return true")
    h.wait_for(a, "return Number(document.querySelector('[data-testid=workspace]').dataset.viewportZoom)>1", 'live zoom')
    a.eval("await window.kurobakoFlushPending();return true")
    camera = a.eval(f"return (await window.mygo.call('Projects.GetCanvas',{json.dumps(project)})).project.viewport")
    bounds = a.eval("const bounds=document.querySelector('.ticket-canvas').getBoundingClientRect();return {left:bounds.left,top:bounds.top}")
    a.eval("document.querySelector('.react-flow__pane').dispatchEvent(new MouseEvent('contextmenu',{bubbles:true,cancelable:true,clientX:500,clientY:350}));return true")
    h.wait_for(a, "return !!document.querySelector('[data-testid=context-add-audio]')", 'zoom context menu')
    a.eval("document.querySelector('[data-testid=context-add-audio]').click();return true")
    h.wait_for(a, "return document.querySelectorAll('.react-flow__node').length===5", 'zoom creation')
    a.eval("await window.kurobakoFlushPending();return true")
    zoomed = a.eval(f"return await window.mygo.call('Projects.GetCanvas',{json.dumps(project)})")
    created = zoomed['nodes'][-1]
    assert abs(created['x'] - (500-bounds['left']-camera['x'])/camera['zoom']) < 0.001, created
    assert abs(created['y'] - (350-bounds['top']-camera['y'])/camera['zoom']) < 0.001, created
    a.eval("document.querySelector('.ticket-canvas').dispatchEvent(new KeyboardEvent('keydown',{key:'z',ctrlKey:true,bubbles:true}));return true")
    h.wait_for(a, "return document.querySelectorAll('.react-flow__node').length===4", 'zoom creation undo')
    a.eval(f"await window.mygo.call('Nodes.UpdateTextNodeBody',{json.dumps(text_id)},'通知刷新');return true")
    h.wait_for(a, "return [...document.querySelectorAll('textarea')].some(element=>element.value==='通知刷新')", 'node change notification')
    a.eval(f"await window.mygo.call('Nodes.UpdateTextNodeBody',{json.dumps(text_id)},'剧本初稿');return true")
    h.wait_for(a, "return [...document.querySelectorAll('textarea')].some(element=>element.value==='剧本初稿')", 'node detail refresh')
    a.eval("await window.kurobakoFlushPending();return true")
    snapshot = a.eval(f"return await window.mygo.call('Projects.GetCanvas',{json.dumps(project)})")
    capture=a.call('capture', {'window':window})
    Path(screenshot).write_bytes(base64.b64decode(capture['png']))
    a.menu('文件','退出 Kurobako')
    return project, 'Ticket 02', snapshot

def restart(a, project, name, snapshot):
    h.wait_for(a,f"return !!document.querySelector('[data-testid=project-card-{project}]')",'restart')
    a.eval(f"document.querySelector('[data-testid=project-card-{project}]').click();return true")
    h.wait_for(a,"return document.querySelectorAll('.react-flow__node').length === 4",'restored nodes')
    actual=a.eval(f"return await window.mygo.call('Projects.GetCanvas',{json.dumps(project)})")
    assert actual == snapshot, (actual,snapshot)
    a.menu('文件','退出 Kurobako')

h.run_flow=flow
h.verify_restart=restart
if __name__=='__main__':
    if '--screenshot' not in sys.argv: sys.argv.extend(['--screenshot','/tmp/kurobako-ticket02-e2e.png'])
    raise SystemExit(h.main())
