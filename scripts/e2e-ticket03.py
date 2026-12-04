#!/usr/bin/env python3
import json
from pathlib import Path

import e2e_harness as harness


def click(automation, selector, *, control=False):
    automation.eval(
        f"""
        const element=document.querySelector({json.dumps(selector)});
        const bounds=element.getBoundingClientRect();
        element.dispatchEvent(new MouseEvent('click',{{
          bubbles:true,cancelable:true,view:window,button:0,detail:1,
          ctrlKey:{str(control).lower()},
          clientX:bounds.left+bounds.width/2,clientY:bounds.top+bounds.height/2,
        }}));
        return true
        """
    )


def real_click(automation, selector):
    automation.eval(
        f"""
        const element=document.querySelector({json.dumps(selector)});
        const bounds=element.getBoundingClientRect();
        const centerX=bounds.left+bounds.width/2,centerY=bounds.top+bounds.height/2;
        const target=document.elementFromPoint(centerX,centerY);
        if(!target||!target.closest({json.dumps(selector)}))throw new Error('click target obscured');
        const base={{bubbles:true,cancelable:true,view:window,button:0,clientX:centerX,clientY:centerY,detail:1}};
        target.dispatchEvent(new PointerEvent('pointerdown',{{...base,pointerId:1,pointerType:'mouse',isPrimary:true,buttons:1}}));
        target.dispatchEvent(new MouseEvent('mousedown',{{...base,buttons:1}}));
        target.dispatchEvent(new PointerEvent('pointerup',{{...base,pointerId:1,pointerType:'mouse',isPrimary:true}}));
        target.dispatchEvent(new MouseEvent('mouseup',base));
        target.dispatchEvent(new MouseEvent('click',base));
        return true
        """
    )


def add(automation, kind):
    click(automation, "[data-testid=toolbar-add]")
    harness.wait_for(
        automation,
        f"return !!document.querySelector('[data-testid=add-{kind}]')",
        "create menu",
    )
    click(automation, f"[data-testid=add-{kind}]")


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
          const persisted=await window.mygo.call('Nodes.GetNode',nodeID);
          const draft=await window.mygo.call('Nodes.GetNodeDraft',nodeID);
          if(
            persisted.node_references.length!==count ||
            draft.references.length!==count
          )return false;
        }}
        return document.querySelectorAll('.react-flow__edge').length==={edges}
        """,
        "edges and draft references",
    )


def connect(automation, source, target):
    harness.wait_for(
        automation,
        f"return !!document.querySelector('[data-id=\"{source}\"] .source') && "
        f"!!document.querySelector('[data-id=\"{target}\"] .target')",
        "connection handles",
    )
    harness.wait_for(
        automation,
        f"""return ['{source}','{target}'].every(id=>{{
          const element=document.querySelector('[data-id="'+id+'"] .react-flow__handle');
          const bounds=element.getBoundingClientRect();
          return getComputedStyle(element).visibility==='visible' &&
            document.elementFromPoint(bounds.x+bounds.width/2,bounds.y+bounds.height/2)===element
        }})""",
        "visible measured nodes",
    )
    automation.eval("await new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)));return true")
    automation.eval(
        f"""
        const source=document.querySelector('[data-id="{source}"] .source');
        const target=document.querySelector('[data-id="{target}"] .target');
        const start=source.getBoundingClientRect(),end=target.getBoundingClientRect();
        const base={{bubbles:true,cancelable:true,view:window,button:0,buttons:1}};
        source.dispatchEvent(new MouseEvent('mousedown',{{...base,clientX:start.x+start.width/2,clientY:start.y+start.height/2}}));
        await new Promise(resolve=>requestAnimationFrame(resolve));
        target.dispatchEvent(new MouseEvent('mousemove',{{...base,clientX:end.x+end.width/2,clientY:end.y+end.height/2}}));
        await new Promise(resolve=>requestAnimationFrame(resolve));
        target.dispatchEvent(new MouseEvent('mouseup',{{...base,buttons:0,clientX:end.x+end.width/2,clientY:end.y+end.height/2}}));
        return true
        """
    )


def begin_drag(automation, source_selector, release_script, label):
    point = automation.eval(
        f"""
        const source=document.querySelector({json.dumps(source_selector)});
        if(!source)throw new Error('missing drag source');
        const start=source.getBoundingClientRect();
        const release=({release_script});
        const base={{bubbles:true,cancelable:true,view:window,button:0,buttons:1}};
        source.dispatchEvent(new MouseEvent('mousedown',{{
          ...base,clientX:start.left+start.width/2,clientY:start.top+start.height/2,
        }}));
        await new Promise(resolve=>requestAnimationFrame(resolve));
        document.dispatchEvent(new MouseEvent('mousemove',{{
          ...base,clientX:release.clientX,clientY:release.clientY,
        }}));
        await new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)));
        return {{clientX:release.clientX,clientY:release.clientY}};
        """
    )
    print(
        f"{label}: hover "
        f"({point['clientX']:.1f}, {point['clientY']:.1f})"
    )
    return point


def release_drag(automation, point, *, escape=False, check_auto_pan=False):
    automation.eval(
        f"""
        const viewport = document.querySelector('.react-flow__viewport');
        const nextFrame = () => new Promise(resolve => requestAnimationFrame(resolve));
        if({str(check_auto_pan).lower()}){{
          const before = viewport.style.transform;
          await nextFrame();
          await nextFrame();
          if(viewport.style.transform === before) throw new Error('edge auto-pan did not start');
        }}
        if({str(escape).lower()}){{
          window.dispatchEvent(new KeyboardEvent('keydown',{{
            key:'Escape',bubbles:true,cancelable:true,
          }}));
          await new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)));
          if(document.querySelector('.canvas-connection-preview')){{
            throw new Error('connection preview survived Escape');
          }}
          if({str(check_auto_pan).lower()}){{
            const after = viewport.style.transform;
            for(let frame=0;frame<4;frame++) await nextFrame();
            if(viewport.style.transform !== after) throw new Error('auto-pan survived Escape');
          }}
        }}
        document.dispatchEvent(new MouseEvent('mouseup',{{
          bubbles:true,cancelable:true,view:window,button:0,buttons:0,
          clientX:{point['clientX']},clientY:{point['clientY']},
        }}));
        await new Promise(resolve=>requestAnimationFrame(resolve));
        return true
        """
    )


def element_point(selector):
    return (
        f"(() => {{"
        f"const element=document.querySelector({json.dumps(selector)});"
        f"if(!element)throw new Error('missing {selector}');"
        f"const rect=element.getBoundingClientRect();"
        f"return {{clientX:rect.left+rect.width/2,clientY:rect.top+rect.height/2}};"
        f"}})()"
    )


def handle_offset_point(node_id, handle, offset_x):
    selector = f'[data-id="{node_id}"] .{handle}'
    return (
        f"(() => {{"
        f"const rect=document.querySelector({json.dumps(selector)}).getBoundingClientRect();"
        f"return {{clientX:rect.left+rect.width/2+({offset_x}),"
        f"clientY:rect.top+rect.height/2}};"
        f"}})()"
    )


def blank_point(automation):
    return automation.eval(
        """
        const root=document.querySelector('[data-testid=flow-canvas]');
        const bounds=root.getBoundingClientRect();
        const handles=[...document.querySelectorAll('.react-flow__handle')].map(handle=>{
          const rect=handle.getBoundingClientRect();
          return {x:rect.left+rect.width/2,y:rect.top+rect.height/2};
        });
        const candidates=[
          [0.18,0.2],[0.82,0.2],[0.2,0.8],[0.8,0.8],[0.5,0.15],[0.5,0.85],
        ];
        for(const [fx,fy] of candidates){
          const clientX=bounds.left+bounds.width*fx;
          const clientY=bounds.top+bounds.height*fy;
          const top=document.elementFromPoint(clientX,clientY);
          if(!top)continue;
          if(!top.closest('.react-flow__pane'))continue;
          if(top.closest(
            '.react-flow__node,.react-flow__handle,.react-flow__edge,'
            +'.react-flow__connectionline,.react-flow__nodesselection,'
            +'.react-flow__selection'
          ))continue;
          if(handles.some(handle=>Math.hypot(handle.x-clientX,handle.y-clientY)<60))continue;
          return {clientX,clientY};
        }
        throw new Error('no blank canvas point');
        """
    )


def snapped_preview_script(node_id, endpoint):
    card_selector = f'[data-id="{node_id}"] .node-main-card'
    handle_selector = f'[data-id="{node_id}"] .{endpoint}'
    return f"""
        const card=document.querySelector({json.dumps(card_selector)});
        const handle=document.querySelector({json.dumps(handle_selector)});
        const path=document.querySelector('.canvas-connection-preview');
        if(!card||!handle||!path)return false;
        if(card.dataset.connectionTarget!=='true')return false;
        if(handle.dataset.connectionSnap!=='true')return false;
        if(path.dataset.snap!=='true')return false;
        if(getComputedStyle(handle).backgroundColor!=='rgb(244, 246, 250)')return false;
        const rim=getComputedStyle(card,'::after');
        if(!rim.boxShadow.includes('inset')||rim.pointerEvents!=='none')return false;
        const point=path.getPointAtLength(path.getTotalLength());
        const matrix=path.getScreenCTM();
        if(!matrix)return false;
        const endpointX=matrix.a*point.x+matrix.c*point.y+matrix.e;
        const endpointY=matrix.b*point.x+matrix.d*point.y+matrix.f;
        const handleRect=handle.getBoundingClientRect();
        return Math.hypot(
          endpointX-(handleRect.left+handleRect.width/2),
          endpointY-(handleRect.top+handleRect.height/2),
        )<=1.5;
    """


def loose_preview_script():
    return """
        const path=document.querySelector('.canvas-connection-preview');
        return !!path && path.dataset.snap!=='true'
          && !document.querySelector('[data-connection-target]');
    """


def settle(automation, milliseconds=400):
    automation.eval(
        f"await new Promise(resolve=>setTimeout(resolve,{milliseconds}));return true"
    )


def expect_counts(automation, edges, references):
    settle(automation)
    wait_counts(automation, edges, references)


def verify_connection_interactions(automation, source, middle, target):
    baseline_edges = 2
    baseline = {middle: 1, target: 1}
    text_output = f'[data-id="{source}"] .source'
    image_input = f'[data-id="{middle}"] .target'
    target_output = f'[data-id="{target}"] .source'
    target_card = element_point(f'[data-id="{target}"] .node-main-card')
    source_card = element_point(f'[data-id="{source}"] .node-main-card')

    point = begin_drag(automation, text_output, target_card, "output to target card")
    harness.wait_for(
        automation,
        snapped_preview_script(target, "target"),
        "target card preview snap",
    )
    release_drag(automation, point)
    wait_counts(automation, 3, {middle: 1, target: 2})
    key(automation, "z", True)
    wait_counts(automation, baseline_edges, baseline)

    point = begin_drag(automation, image_input, target_card, "input reverse to target card")
    harness.wait_for(
        automation,
        snapped_preview_script(target, "source"),
        "reverse target card preview snap",
    )
    release_drag(automation, point)
    wait_counts(automation, 3, {middle: 2, target: 1})
    key(automation, "z", True)
    wait_counts(automation, baseline_edges, baseline)

    real_click(automation, text_output)
    real_click(automation, f'[data-id="{target}"] .target')
    wait_counts(automation, 3, {middle: 1, target: 2})
    key(automation, "z", True)
    wait_counts(automation, baseline_edges, baseline)

    point = begin_drag(
        automation,
        text_output,
        element_point(f'[data-id="{target}"] .source'),
        "same-type handle",
    )
    harness.wait_for(automation, loose_preview_script(), "same-type preview without snap")
    release_drag(automation, point)
    expect_counts(automation, baseline_edges, baseline)

    point = begin_drag(automation, text_output, source_card, "self card")
    harness.wait_for(automation, loose_preview_script(), "self preview without snap")
    release_drag(automation, point)
    expect_counts(automation, baseline_edges, baseline)

    point = begin_drag(
        automation,
        text_output,
        element_point(f'[data-id="{middle}"] .node-main-card'),
        "duplicate direction",
    )
    harness.wait_for(automation, loose_preview_script(), "duplicate preview without snap")
    release_drag(automation, point)
    expect_counts(automation, baseline_edges, baseline)

    blank = blank_point(automation)
    point = begin_drag(
        automation,
        text_output,
        f"(() => ({{clientX:{blank['clientX']},clientY:{blank['clientY']}}}))()",
        "blank canvas",
    )
    harness.wait_for(automation, loose_preview_script(), "blank preview without snap")
    release_drag(automation, point)
    expect_counts(automation, baseline_edges, baseline)

    begin_drag(
        automation,
        text_output,
        element_point(f'[data-id="{target}"] .target'),
        "hover handle, release on blank canvas",
    )
    harness.wait_for(automation, snapped_preview_script(target, "target"), "hovered handle")
    release_drag(automation, blank)
    expect_counts(automation, baseline_edges, baseline)

    point = begin_drag(
        automation,
        target_output,
        handle_offset_point(source, "target", -10),
        "magnetic snap",
    )
    harness.wait_for(
        automation,
        snapped_preview_script(source, "target"),
        "magnetic preview snap",
    )
    release_drag(automation, point)
    wait_counts(automation, 3, {middle: 1, source: 1, target: 1})
    key(automation, "z", True)
    wait_counts(automation, baseline_edges, baseline)

    point = begin_drag(
        automation,
        target_output,
        handle_offset_point(source, "target", -13),
        "beyond magnetic radius",
    )
    harness.wait_for(automation, loose_preview_script(), "beyond-radius preview without snap")
    release_drag(automation, point)
    expect_counts(automation, baseline_edges, baseline)

    point = begin_drag(automation, text_output, target_card, "Escape cancel")
    harness.wait_for(
        automation,
        snapped_preview_script(target, "target"),
        "Escape preview snap",
    )
    release_drag(automation, point, escape=True)
    expect_counts(automation, baseline_edges, baseline)

    real_click(automation, f'[data-id="{target}"] .node-main-card')
    harness.wait_for(
        automation,
        f"return document.querySelector('[data-testid=node-configuration-dock]')"
        f"?.dataset.nodeId==={json.dumps(target)}",
        "target configuration dock",
    )
    point = begin_drag(
        automation,
        text_output,
        element_point("[data-testid=node-configuration-dock]"),
        "configuration dock",
    )
    harness.wait_for(automation, loose_preview_script(), "dock preview without snap")
    release_drag(automation, point)
    expect_counts(automation, baseline_edges, baseline)
    close_config(automation)

    point = begin_drag(
        automation,
        text_output,
        """(() => {
          const bounds = document.querySelector('[data-testid=flow-canvas]').getBoundingClientRect();
          return {clientX: bounds.right - 5, clientY: bounds.top + bounds.height * 0.6};
        })()""",
        "Escape during edge auto-pan",
    )
    release_drag(automation, point, escape=True, check_auto_pan=True)
    expect_counts(automation, baseline_edges, baseline)


def key(automation, value, control=False):
    automation.eval(
        f"""
        const canvas=document.querySelector('.ticket-canvas');
        canvas.focus();
        canvas.dispatchEvent(new KeyboardEvent('keydown',{{
          key:{json.dumps(value)},ctrlKey:{str(control).lower()},
          bubbles:true,cancelable:true,
        }}));
        return true
        """
    )


def config_key(automation, value, control=False):
    automation.eval(
        f"""
        const dock=document.querySelector(
          '[data-testid=node-configuration-dock]'
        );
        if(!dock)throw new Error('missing configuration dock');
        dock.dispatchEvent(new KeyboardEvent('keydown',{{
          key:{json.dumps(value)},ctrlKey:{str(control).lower()},
          bubbles:true,cancelable:true,
        }}));
        return true
        """
    )


def open_editor(automation, node_id):
    automation.eval(
        f"""
        const node=document.querySelector('[data-id="{node_id}"]');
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
        "return !!document.querySelector('.text-editor-window .tiptap')",
        "Tiptap editor",
    )


close_config = harness.close_config


def flow(automation, window, _pid, screenshot):
    harness.create_project(automation, "Ticket 03")
    for kind in ("text", "image", "video"):
        add(automation, kind)
    harness.wait_for(
        automation,
        "return document.querySelectorAll('.react-flow__node').length===3",
        "nodes",
    )
    identifiers = automation.eval(
        "return [...document.querySelectorAll('.react-flow__node')].map(element=>element.dataset.id)"
    )
    source, middle, target = identifiers

    connect(automation, source, middle)
    wait_counts(automation, 1, {middle: 1})
    key(automation, "z", True)
    wait_counts(automation, 0, {middle: 0})
    connect(automation, source, middle)
    wait_counts(automation, 1, {middle: 1})
    connect(automation, middle, target)
    wait_counts(automation, 2, {middle: 1, target: 1})
    assert automation.eval(
        f"return (await window.mygo.call('Nodes.GetNode',{json.dumps(target)}))"
        f".node_references.some(reference=>"
        f"reference.source_node_id==={json.dumps(middle)})"
    )

    open_editor(automation, source)
    automation.eval(
        "const editor=document.querySelector('.text-editor-window .tiptap');"
        "editor.focus();document.execCommand('insertText',false,'第一版剧本');return true"
    )
    automation.eval("await window.kurobakoFlushPending();return true")
    click(automation, "[data-testid=close-text-editor]")
    harness.wait_for(
        automation,
        "return !document.querySelector('.text-editor-window')",
        "editor close",
    )
    real_click(automation, f'[data-id="{middle}"] .node-main-card')
    harness.wait_for(
        automation,
        f"return document.querySelector('[data-testid=node-configuration-dock]')"
        f"?.dataset.nodeId==={json.dumps(middle)} && "
        "document.querySelector('.configuration-text-pill')"
        "?.textContent.includes('第一版剧本')",
        "first reference text pill",
    )
    close_config(automation)

    open_editor(automation, source)
    automation.eval(
        "const editor=document.querySelector('.text-editor-window .tiptap');"
        "editor.focus();document.execCommand('selectAll');document.execCommand('insertText',false,'第二版剧本');return true"
    )
    automation.eval("await window.kurobakoFlushPending();return true")
    click(automation, "[data-testid=close-text-editor]")
    harness.wait_for(
        automation,
        "return !document.querySelector('.text-editor-window')",
        "editor close",
    )
    real_click(automation, f'[data-id="{middle}"] .node-main-card')
    harness.wait_for(
        automation,
        f"return document.querySelector('[data-testid=node-configuration-dock]')"
        f"?.dataset.nodeId==={json.dumps(middle)} && "
        "document.querySelector('.configuration-text-pill')"
        "?.textContent.includes('第二版剧本')",
        "second reference text pill",
    )
    wait_counts(automation, 2, {middle: 1, target: 1})

    click(automation, ".configuration-text-pill button")
    wait_counts(automation, 1, {middle: 0, target: 1})
    config_key(automation, "z", True)
    wait_counts(automation, 2, {middle: 1, target: 1})
    harness.wait_for(
        automation,
        "return document.querySelector('.configuration-text-pill')"
        "?.textContent.includes('第二版剧本')",
        "restored reference text pill",
    )
    click(automation, ".configuration-text-pill button")
    wait_counts(automation, 1, {middle: 0, target: 1})
    connect(automation, source, middle)
    wait_counts(automation, 2, {middle: 1, target: 1})
    close_config(automation)

    automation.eval(
        f"""
        const edge=document.querySelector('.react-flow__edge[data-id="{source}->{middle}"]');
        edge.dispatchEvent(new MouseEvent('contextmenu',{{
          bubbles:true,cancelable:true,clientX:500,clientY:300,
        }}));
        return true
        """
    )
    harness.wait_for(
        automation,
        "return !!document.querySelector('[data-testid=edge-context-disconnect]')",
        "edge context menu",
    )
    click(automation, "[data-testid=edge-context-disconnect]")
    wait_counts(automation, 1, {middle: 0, target: 1})
    key(automation, "z", True)
    wait_counts(automation, 2, {middle: 1, target: 1})

    real_click(automation, f'[data-id="{source}"] .node-main-card')
    harness.wait_for(
        automation,
        f"return document.querySelector('[data-id=\"{source}\"]').classList.contains('selected')",
        "source selection",
    )
    key(automation, "Delete")
    wait_counts(automation, 1, {middle: 0, target: 1})
    key(automation, "z", True)
    wait_counts(automation, 2, {middle: 1, target: 1})
    harness.wait_for(
        automation,
        f"return !!document.querySelector('[data-id=\"{source}\"]')",
        "source restore",
    )
    verify_connection_interactions(automation, source, middle, target)

    automation.eval("await window.kurobakoFlushPending();return true")
    project = automation.eval(
        "return document.querySelector('[data-testid=workspace]').dataset.projectId"
    )
    snapshot = automation.eval(
        f"return await window.mygo.call('Projects.GetCanvas',{json.dumps(project)})"
    )
    harness.capture_window(automation, window, Path(screenshot))
    automation.menu("文件", "退出 Kurobako")
    return project, "Ticket 03", snapshot


def restart(automation, project, _name, snapshot):
    harness.wait_for(
        automation,
        f"return !!document.querySelector('[data-testid=project-card-{project}]')",
        "restart",
    )
    automation.eval(
        f"document.querySelector('[data-testid=open-project-{project}]').click();return true"
    )
    by_id = {entry["node"]["id"]: entry for entry in snapshot["nodes"]}
    target_node = next(
        entry["node"]["id"]
        for entry in snapshot["nodes"]
        if any(
            reference["source_node_id"] in by_id
            and by_id[reference["source_node_id"]]["node"]["node_references"]
            for reference in entry["node"]["node_references"]
        )
    )
    middle_node = by_id[target_node]["node"]["node_references"][0][
        "source_node_id"
    ]
    wait_counts(automation, 2, {middle_node: 1, target_node: 1})
    actual = automation.eval(
        f"return await window.mygo.call('Projects.GetCanvas',{json.dumps(project)})"
    )
    assert actual == snapshot, (actual, snapshot)
    automation.menu("文件", "退出 Kurobako")


if __name__ == "__main__":
    raise SystemExit(harness.main("ticket03", flow, restart))
