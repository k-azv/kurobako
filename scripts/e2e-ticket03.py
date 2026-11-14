#!/usr/bin/env python3
import importlib.util
import json
from pathlib import Path

spec = importlib.util.spec_from_file_location("ticket01", Path(__file__).with_name("e2e-ticket01.py"))
harness = importlib.util.module_from_spec(spec)
spec.loader.exec_module(harness)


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


def close_config(automation):
    automation.eval(
        "document.querySelector('[data-testid=node-configuration-dock]')"
        "?.dispatchEvent(new KeyboardEvent('keydown',{"
        "key:'Escape',bubbles:true,cancelable:true}));return true"
    )
    harness.wait_for(
        automation,
        "return !document.querySelector('[data-testid=node-configuration-dock]')",
        "configuration close",
    )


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
        f"document.querySelector('[data-testid=project-card-{project}]').click();return true"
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


harness.run_flow = flow
harness.verify_restart = restart
if __name__ == "__main__":
    raise SystemExit(harness.main("ticket03"))
