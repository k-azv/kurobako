#!/usr/bin/env python3
import importlib.util
import json
import base64
from pathlib import Path

spec = importlib.util.spec_from_file_location("ticket01", Path(__file__).with_name("e2e-ticket01.py"))
harness = importlib.util.module_from_spec(spec)
spec.loader.exec_module(harness)


def wait_counts(automation, edges, references):
    harness.wait_for(automation, f"return document.querySelectorAll('.react-flow__edge').length==={edges} && document.querySelectorAll('[data-reference-source]').length==={references}", "edges and draft references")


def connect(automation, source, target):
    harness.wait_for(automation, f"return !!document.querySelector('[data-id=\"{source}\"] .source') && !!document.querySelector('[data-id=\"{target}\"] .target')", "connection handles")
    harness.wait_for(automation, f"""return ['{source}','{target}'].every(id=>{{const element=document.querySelector('[data-id="'+id+'"] .react-flow__handle');const bounds=element.getBoundingClientRect();return getComputedStyle(element).visibility==='visible' && document.elementFromPoint(bounds.x+bounds.width/2,bounds.y+bounds.height/2)===element}})""", "visible measured nodes")
    automation.eval("await new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)));return true")
    automation.eval(f"""
    const source=document.querySelector('[data-id="{source}"] .source');
    const target=document.querySelector('[data-id="{target}"] .target');
    const start=source.getBoundingClientRect(),end=target.getBoundingClientRect();
    const base={{bubbles:true,cancelable:true,view:window,button:0,buttons:1}};
    source.dispatchEvent(new MouseEvent('mousedown',{{...base,clientX:start.x+start.width/2,clientY:start.y+start.height/2}}));
    await new Promise(resolve=>requestAnimationFrame(resolve));
    target.dispatchEvent(new MouseEvent('mousemove',{{...base,clientX:end.x+end.width/2,clientY:end.y+end.height/2}}));
    await new Promise(resolve=>requestAnimationFrame(resolve));
    target.dispatchEvent(new MouseEvent('mouseup',{{...base,buttons:0,clientX:end.x+end.width/2,clientY:end.y+end.height/2}}));
    return true;
    """)


def key(automation, value, control=False):
    automation.eval(f"const canvas=document.querySelector('.ticket-canvas');canvas.focus();canvas.dispatchEvent(new KeyboardEvent('keydown',{{key:{json.dumps(value)},ctrlKey:{str(control).lower()},bubbles:true}}));return true")


def flow(automation, window, pid, screenshot):
    harness.wait_for(automation, "return !!document.querySelector('[data-testid=create-project-input]')", "entry")
    harness.set_input(automation, "create-project-input", "Ticket 03")
    automation.eval("document.querySelector('[data-testid=create-project-submit]').click();return true")
    harness.wait_for(automation, "return !!document.querySelector('.ticket-canvas')", "canvas")
    for kind in ["text", "image", "video"]:
        automation.eval(f"document.querySelector('[data-testid=add-{kind}]').click();return true")
    harness.wait_for(automation, "return document.querySelectorAll('.react-flow__node').length===3", "nodes")
    identifiers = automation.eval("return [...document.querySelectorAll('.react-flow__node')].map(element=>element.dataset.id)")
    source, middle, target = identifiers
    connect(automation, source, middle)
    wait_counts(automation, 1, 1)
    key(automation, "z", True)
    wait_counts(automation, 0, 0)
    connect(automation, source, middle)
    wait_counts(automation, 1, 1)
    connect(automation, middle, target)
    wait_counts(automation, 2, 2)
    assert automation.eval(f"return document.querySelector('[data-id=\"{target}\"] [data-reference-source]').dataset.referenceSource") == middle

    def edit_source(body):
        automation.eval(
            f"""
            const input=document.querySelector('[data-id="{source}"] textarea');
            Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype,'value').set.call(input,{json.dumps(body)});
            input.dispatchEvent(new Event('input',{{bubbles:true}}));
            return true
            """
        )

    edit_source("第一版剧本")
    harness.wait_for(automation, f"return document.querySelector('[data-id=\"{middle}\"] .node-references').textContent.includes({json.dumps('第一版剧本')})", "first reference summary")
    automation.eval("await window.kurobakoFlushPending();return true")
    first_asset = automation.eval(f"return (await window.mygo.call('Nodes.GetNode',{json.dumps(source)})).current_asset_id")
    assert first_asset, "first text edit did not create an asset"

    edit_source("第二版剧本")
    automation.eval("await window.kurobakoFlushPending();return true")
    second_asset = automation.eval(f"return (await window.mygo.call('Nodes.GetNode',{json.dumps(source)})).current_asset_id")
    assert second_asset == first_asset, (first_asset, second_asset)
    harness.wait_for(automation, f"return document.querySelector('[data-id=\"{middle}\"] .node-references').textContent.includes({json.dumps('第二版剧本')})", "second reference summary")
    wait_counts(automation, 2, 2)
    automation.eval(f"document.querySelector('[data-id=\"{middle}\"] [data-reference-source] button').click();return true")
    wait_counts(automation, 1, 1)
    key(automation, "z", True)
    wait_counts(automation, 2, 2)
    automation.eval(f"document.querySelector('[data-id=\"{middle}\"] [data-reference-source] button').click();return true")
    wait_counts(automation, 1, 1)
    connect(automation, source, middle)
    wait_counts(automation, 2, 2)
    automation.eval(f"document.querySelector('.react-flow__edge[data-id=\"{source}->{middle}\"]').dispatchEvent(new MouseEvent('click',{{bubbles:true}}));return true")
    key(automation, "Delete")
    wait_counts(automation, 1, 1)
    connect(automation, source, middle)
    wait_counts(automation, 2, 2)
    automation.eval(f"document.querySelector('.react-flow__node[data-id=\"{source}\"]').dispatchEvent(new MouseEvent('click',{{bubbles:true}}));return true")
    key(automation, "Delete")
    wait_counts(automation, 1, 1)
    key(automation, "z", True)
    wait_counts(automation, 2, 2)
    automation.eval("await window.kurobakoFlushPending();return true")
    project = automation.eval("return document.querySelector('[data-testid=workspace]').dataset.projectId")
    snapshot = automation.eval(f"return await window.mygo.call('Projects.GetCanvas',{json.dumps(project)})")
    capture = automation.call("capture", {"window": window})
    Path(screenshot).parent.mkdir(parents=True, exist_ok=True)
    Path(screenshot).write_bytes(base64.b64decode(capture["png"]))
    automation.menu("文件", "退出 Kurobako")
    return project, "Ticket 03", snapshot


def restart(automation, project, name, snapshot):
    harness.wait_for(automation, f"return !!document.querySelector('[data-testid=project-card-{project}]')", "restart")
    automation.eval(f"document.querySelector('[data-testid=project-card-{project}]').click();return true")
    wait_counts(automation, 2, 2)
    actual = automation.eval(f"return await window.mygo.call('Projects.GetCanvas',{json.dumps(project)})")
    assert actual == snapshot, (actual, snapshot)
    automation.menu("文件", "退出 Kurobako")


harness.run_flow = flow
harness.verify_restart = restart
if __name__ == "__main__":
    raise SystemExit(harness.main("ticket03"))
