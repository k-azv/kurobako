#!/usr/bin/env python3
import importlib.util
import json
import time
from pathlib import Path

import e2e_harness as harness

spec = importlib.util.spec_from_file_location(
    "ticket02",
    Path(__file__).with_name("e2e-ticket02.py"),
)
ticket02 = importlib.util.module_from_spec(spec)
spec.loader.exec_module(ticket02)

spec = importlib.util.spec_from_file_location(
    "ticket03",
    Path(__file__).with_name("e2e-ticket03.py"),
)
ticket03 = importlib.util.module_from_spec(spec)
spec.loader.exec_module(ticket03)


def contextmenu(automation, selector, x, y):
    return automation.eval(
        f"""
        const target=document.elementFromPoint({x},{y});
        const expected=document.querySelector({json.dumps(selector)});
        if(!target||!expected||!expected.contains(target)){{
          throw new Error('contextmenu target is obscured');
        }}
        const event=new MouseEvent('contextmenu',{{
          bubbles:true,cancelable:true,view:window,
          button:2,buttons:2,clientX:{x},clientY:{y},
        }});
        const dispatched=target.dispatchEvent(event);
        return {{dispatched,prevented:event.defaultPrevented}}
        """
    )


def wait_menu(automation, test_id, first_item):
    harness.wait_for(
        automation,
        f"return !!document.querySelector('[data-testid={test_id}]') && "
        f"document.activeElement?.getAttribute('data-testid')==={json.dumps(first_item)}",
        f"{test_id} focus",
    )


def wait_menu_closed(automation, test_id):
    harness.wait_for(
        automation,
        f"return !document.querySelector('[data-testid={test_id}]')",
        f"{test_id} close",
    )


def menu_sequence(automation, test_id):
    return automation.eval(
        f"""
        return [...document.querySelectorAll(
          '[data-testid={test_id}] [role=menuitem], [data-testid={test_id}] [role=separator]'
        )].map(item=>item.getAttribute('role')==='separator'
          ? 'separator'
          : item.getAttribute('data-testid'))
        """
    )


def flow(automation, window, _pid, screenshot):
    project = harness.create_project(automation, "Desktop Context Menu")
    harness.wait_for(
        automation,
        "return !!document.querySelector('[data-testid=workspace]') && "
        "!!document.querySelector('.ticket-canvas')",
        "workspace canvas",
    )
    shell = automation.eval(
        """
        const workspace=document.querySelector('[data-testid=workspace]');
        const event=new MouseEvent('contextmenu',{
          bubbles:true,cancelable:true,view:window,button:2,buttons:2,
          clientX:innerWidth/2,clientY:12,
        });
        const dispatched=workspace.dispatchEvent(event);
        return {dispatched,prevented:event.defaultPrevented}
        """
    )
    assert shell == {"dispatched": False, "prevented": True}, shell

    project_input = automation.eval(
        """
        const input=document.querySelector('[data-testid=project-name]');
        const bounds=input.getBoundingClientRect();
        const event=new MouseEvent('contextmenu',{
          bubbles:true,cancelable:true,view:window,button:2,buttons:2,
          clientX:bounds.left+4,clientY:bounds.top+bounds.height/2,
        });
        const dispatched=input.dispatchEvent(event);
        return {dispatched,prevented:event.defaultPrevented}
        """
    )
    assert project_input == {"dispatched": True, "prevented": False}, project_input
    assert not automation.eval(
        "return !!document.querySelector('[data-testid=canvas-context-menu],"
        "[data-testid=node-context-menu],[data-testid=edge-context-menu]')"
    )

    ticket02.add_node(automation, "text")
    harness.wait_for(
        automation,
        "return document.querySelectorAll('.react-flow__node').length===1",
        "text node",
    )
    text_node = ticket02.node_ids(automation)[0]
    ticket02.open_node_editor(automation, text_node)
    ticket02.replace_editor_text(automation, "复制选区正文0123456789abcdefghij")
    ticket02.close_editor(automation)
    harness.wait_for(
        automation,
        f"return document.querySelector('[data-id=\"{text_node}\"] .markdown-preview')"
        "?.textContent.includes('复制选区正文')",
        "markdown preview",
    )

    selection = automation.eval(
        f"""
        const preview=document.querySelector(
          '[data-id="{text_node}"] .markdown-preview p'
        );
        const range=document.createRange();
        range.selectNodeContents(preview);
        const selection=window.getSelection();
        selection.removeAllRanges();
        selection.addRange(range);
        const rect=range.getClientRects()[0]||range.getBoundingClientRect();
        const x=rect.left+Math.min(2,rect.width/2);
        const y=rect.top+rect.height/2;
        const target=document.elementFromPoint(x,y);
        const event=new MouseEvent('contextmenu',{{
          bubbles:true,cancelable:true,view:window,button:2,buttons:2,
          clientX:x,clientY:y,
        }});
        const dispatched=target.dispatchEvent(event);
        return {{
          dispatched,
          prevented:event.defaultPrevented,
          selection:window.getSelection().toString(),
          menu:!!document.querySelector('[data-testid=node-context-menu]'),
        }}
        """
    )
    assert selection == {
        "dispatched": True,
        "prevented": False,
        "selection": "复制选区正文0123456789abcdefghij",
        "menu": False,
    }, selection
    automation.eval("window.getSelection().removeAllRanges();return true")

    partial = automation.eval(
        f"""
        const preview=document.querySelector(
          '[data-id="{text_node}"] .markdown-preview p'
        );
        const text=preview.firstChild;
        const selectedRange=document.createRange();
        selectedRange.setStart(text,0);
        selectedRange.setEnd(text,5);
        const selection=window.getSelection();
        selection.removeAllRanges();
        selection.addRange(selectedRange);
        const selectedRect=selectedRange.getClientRects()[0];
        const selectedX=selectedRect.left+selectedRect.width/2;
        const selectedY=selectedRect.top+selectedRect.height/2;
        const selectedTarget=document.elementFromPoint(selectedX,selectedY);
        const selectedEvent=new MouseEvent('contextmenu',{{
          bubbles:true,cancelable:true,view:window,button:2,buttons:2,
          clientX:selectedX,clientY:selectedY,
        }});
        const selectedDispatched=selectedTarget.dispatchEvent(selectedEvent);
        const node=document.querySelector('[data-id="{text_node}"]');
        node.focus();
        const selectedKeyboard=new KeyboardEvent('keydown',{{
          key:'F10',code:'F10',shiftKey:true,bubbles:true,cancelable:true,
        }});
        const selectedKeyboardDispatched=node.dispatchEvent(selectedKeyboard);

        const unselectedRange=document.createRange();
        unselectedRange.setStart(text,5);
        unselectedRange.setEnd(text,6);
        const unselectedRect=unselectedRange.getClientRects()[0];
        const unselectedX=unselectedRect.left+unselectedRect.width/4;
        const unselectedY=unselectedRect.top+unselectedRect.height/2;
        const unselectedTarget=document.elementFromPoint(unselectedX,unselectedY);
        const unselectedEvent=new MouseEvent('contextmenu',{{
          bubbles:true,cancelable:true,view:window,button:2,buttons:2,
          clientX:unselectedX,clientY:unselectedY,
        }});
        const unselectedDispatched=unselectedTarget.dispatchEvent(unselectedEvent);
        return {{
          selectedDispatched,
          selectedPrevented:selectedEvent.defaultPrevented,
          selectedMenu:!!document.querySelector('[data-testid=node-context-menu]'),
          selectedKeyboardDispatched,
          selectedKeyboardPrevented:selectedKeyboard.defaultPrevented,
          unselectedDispatched,
          unselectedPrevented:unselectedEvent.defaultPrevented,
        }}
        """
    )
    assert partial == {
        "selectedDispatched": True,
        "selectedPrevented": False,
        "selectedMenu": False,
        "selectedKeyboardDispatched": True,
        "selectedKeyboardPrevented": False,
        "unselectedDispatched": False,
        "unselectedPrevented": True,
    }, partial
    wait_menu(automation, "node-context-menu", "node-context-edit")
    automation.eval(
        "document.activeElement.dispatchEvent(new KeyboardEvent('keydown',"
        "{key:'Escape',code:'Escape',bubbles:true,cancelable:true}));return true"
    )
    wait_menu_closed(automation, "node-context-menu")
    canvas_key = automation.eval(
        f"""
        const canvas=document.querySelector('.ticket-canvas');
        const text=document.querySelector('[data-id="{text_node}"] .markdown-preview p').firstChild;
        const range=document.createRange();
        range.setStart(text,0);
        range.setEnd(text,5);
        const selection=window.getSelection();
        selection.removeAllRanges();
        selection.addRange(range);
        canvas.focus();
        const textBeforeKey=selection.toString();
        const event=new KeyboardEvent('keydown',{{
          key:'ContextMenu',code:'ContextMenu',bubbles:true,cancelable:true,
        }});
        canvas.dispatchEvent(event);
        return {{text:textBeforeKey,prevented:event.defaultPrevented}};
        """
    )
    assert canvas_key == {"text": "复制选区正", "prevented": True}, canvas_key
    wait_menu(automation, "node-context-menu", "node-context-edit")
    automation.eval(
        "document.activeElement.dispatchEvent(new KeyboardEvent('keydown',"
        "{key:'Escape',code:'Escape',bubbles:true,cancelable:true}));return true"
    )
    wait_menu_closed(automation, "node-context-menu")
    automation.eval("window.getSelection().removeAllRanges();return true")

    pane = automation.eval(
        """
        const pane=document.querySelector('.react-flow__pane');
        const bounds=pane.getBoundingClientRect();
        return {
          left:bounds.left,top:bounds.top,right:bounds.right,bottom:bounds.bottom,
          viewportX:Number(document.querySelector('[data-testid=workspace]').dataset.viewportX),
          viewportY:Number(document.querySelector('[data-testid=workspace]').dataset.viewportY),
          zoom:Number(document.querySelector('[data-testid=workspace]').dataset.viewportZoom),
        }
        """
    )
    edge_x = pane["right"] - 24
    edge_y = pane["bottom"] - 24
    pane_event = contextmenu(automation, ".react-flow__pane", edge_x, edge_y)
    assert pane_event == {"dispatched": False, "prevented": True}, pane_event
    wait_menu(automation, "canvas-context-menu", "context-add-text")
    automation.eval(
        "document.activeElement.dispatchEvent(new KeyboardEvent('keydown',"
        "{key:'Escape',code:'Escape',bubbles:true,cancelable:true}));return true"
    )
    wait_menu_closed(automation, "canvas-context-menu")
    harness.wait_for(
        automation,
        "return document.activeElement?.matches('.ticket-canvas')",
        "blank canvas menu returns focus to the canvas",
    )
    contextmenu(automation, ".react-flow__pane", edge_x, edge_y)
    wait_menu(automation, "canvas-context-menu", "context-add-text")
    assert menu_sequence(automation, "canvas-context-menu") == [
        "context-add-text",
        "context-add-image",
        "context-add-video",
        "context-add-audio",
        "separator",
        "context-import-media",
        "separator",
        "context-fit-view",
    ]
    menu_bounds = automation.eval(
        """
        const popup=document.querySelector('[data-testid=canvas-context-menu]');
        const bounds=popup.getBoundingClientRect();
        return {
          left:bounds.left,top:bounds.top,right:bounds.right,bottom:bounds.bottom,
          viewportWidth:innerWidth,viewportHeight:innerHeight,
          scrollHeight:popup.scrollHeight,clientHeight:popup.clientHeight,
        }
        """
    )
    assert menu_bounds["left"] >= 0, menu_bounds
    assert menu_bounds["top"] >= 0, menu_bounds
    assert menu_bounds["right"] <= menu_bounds["viewportWidth"], menu_bounds
    assert menu_bounds["bottom"] <= menu_bounds["viewportHeight"], menu_bounds

    automation.eval(
        "document.activeElement.dispatchEvent(new KeyboardEvent('keydown',"
        "{key:'End',code:'End',bubbles:true,cancelable:true}));return true"
    )
    harness.wait_for(
        automation,
        "return document.activeElement?.getAttribute('data-testid')==='context-fit-view'",
        "canvas menu end",
    )
    automation.eval(
        "document.activeElement.dispatchEvent(new KeyboardEvent('keydown',"
        "{key:'Home',code:'Home',bubbles:true,cancelable:true}));return true"
    )
    harness.wait_for(
        automation,
        "return document.activeElement?.getAttribute('data-testid')==='context-add-text'",
        "canvas menu home",
    )
    before_ids = set(ticket02.node_ids(automation))
    automation.eval(
        "document.activeElement.dispatchEvent(new KeyboardEvent('keydown',"
        "{key:'Enter',code:'Enter',bubbles:true,cancelable:true}));return true"
    )
    harness.wait_for(
        automation,
        "return document.querySelectorAll('.react-flow__node').length===2",
        "edge menu creation",
    )
    created_id = next(
        node_id for node_id in ticket02.node_ids(automation) if node_id not in before_ids
    )
    canvas = automation.eval(
        f"return await window.mygo.call('Projects.GetCanvas',{json.dumps(project)})"
    )
    created = next(entry for entry in canvas["nodes"] if entry["node"]["id"] == created_id)
    expected_x = (edge_x - pane["left"] - pane["viewportX"]) / pane["zoom"]
    expected_y = (edge_y - pane["top"] - pane["viewportY"]) / pane["zoom"]
    assert abs(created["x"] - expected_x) < 0.01, (created, expected_x, expected_y)
    assert abs(created["y"] - expected_y) < 0.01, (created, expected_x, expected_y)

    harness.wait_for(
        automation,
        "return !document.querySelector('[data-testid=canvas-context-menu]')",
        "canvas menu closed after add",
    )
    automation.eval(
        f"""
        const child=document.querySelector('[data-id="{text_node}"] .markdown-preview');
        child.dispatchEvent(new KeyboardEvent('keydown',{{
          key:'F10',code:'F10',shiftKey:true,bubbles:true,cancelable:true,
        }}));
        return true
        """
    )
    harness.wait_for(
        automation,
        "return !document.querySelector('[data-testid=node-context-menu]')",
        "child key event does not open canvas selection menu",
    )

    ticket02.real_click(automation, f'[data-id="{text_node}"] .node-main-card')
    harness.wait_for(
        automation,
        f"return document.querySelector('[data-id=\"{text_node}\"]').classList.contains('selected')",
        "node selected",
    )
    harness.close_config(automation)
    automation.eval(
        f"""
        const node=document.querySelector('[data-id="{text_node}"]');
        node.focus();
        node.dispatchEvent(new KeyboardEvent('keydown',{{
          key:'F10',code:'F10',shiftKey:true,bubbles:true,cancelable:true,
        }}));
        return true
        """
    )
    wait_menu(automation, "node-context-menu", "node-context-edit")
    assert menu_sequence(automation, "node-context-menu") == [
        "node-context-edit",
        "node-context-rename",
        "separator",
        "node-context-save-library",
        "separator",
        "node-context-delete",
    ]
    automation.eval(
        "document.activeElement.dispatchEvent(new KeyboardEvent('keydown',"
        "{key:'End',code:'End',bubbles:true,cancelable:true}));return true"
    )
    harness.wait_for(
        automation,
        "return document.activeElement?.getAttribute('data-testid')==='node-context-delete'",
        "node menu end",
    )
    automation.eval(
        "document.activeElement.dispatchEvent(new KeyboardEvent('keydown',"
        "{key:'Home',code:'Home',bubbles:true,cancelable:true}));return true"
    )
    harness.wait_for(
        automation,
        "return document.activeElement?.getAttribute('data-testid')==='node-context-edit'",
        "node menu home",
    )
    automation.eval(
        "document.activeElement.dispatchEvent(new KeyboardEvent('keydown',"
        "{key:'ArrowDown',code:'ArrowDown',bubbles:true,cancelable:true}));return true"
    )
    harness.wait_for(
        automation,
        "return document.activeElement?.getAttribute('data-testid')==='node-context-rename'",
        "node menu edit to rename",
    )
    automation.eval(
        "document.activeElement.dispatchEvent(new KeyboardEvent('keydown',"
        "{key:'ArrowDown',code:'ArrowDown',bubbles:true,cancelable:true}));return true"
    )
    harness.wait_for(
        automation,
        "return document.activeElement?.getAttribute('data-testid')==="
        "'node-context-save-library'",
        "node menu navigation",
    )
    automation.eval(
        "document.activeElement.dispatchEvent(new KeyboardEvent('keydown',"
        "{key:'Escape',code:'Escape',bubbles:true,cancelable:true}));return true"
    )
    wait_menu_closed(automation, "node-context-menu")
    harness.wait_for(
        automation,
        f"return document.activeElement===document.querySelector('[data-id=\"{text_node}\"]')",
        "node menu focus restore",
    )

    ticket02.click(automation, "[data-testid=zoom-fit]")
    time.sleep(0.4)
    ticket03.connect(automation, text_node, created_id)
    harness.wait_for(
        automation,
        "return document.querySelectorAll('.react-flow__edge').length===1",
        "edge created",
    )
    edge_point = automation.eval(
        """
        const path=document.querySelector('.react-flow__edge-path');
        const length=path.getTotalLength();
        const point=path.getPointAtLength(length/2);
        const screen=new DOMPoint(point.x,point.y).matrixTransform(path.getScreenCTM());
        return [screen.x,screen.y]
        """
    )
    automation.eval(
        f"""
        const path=document.querySelector('.react-flow__edge-path');
        const [x,y]={json.dumps(edge_point)};
        path.dispatchEvent(new MouseEvent('contextmenu',{{
          bubbles:true,cancelable:true,view:window,button:2,buttons:2,
          clientX:x,clientY:y,
        }}));
        return true
        """
    )
    wait_menu(automation, "edge-context-menu", "edge-context-disconnect")
    automation.eval(
        "document.activeElement.dispatchEvent(new KeyboardEvent('keydown',"
        "{key:'Escape',code:'Escape',bubbles:true,cancelable:true}));return true"
    )
    wait_menu_closed(automation, "edge-context-menu")
    harness.wait_for(
        automation,
        "return document.querySelectorAll('.react-flow__edge').length===1",
        "edge remains after menu escape",
    )
    automation.eval(
        f"""
        const path=document.querySelector('.react-flow__edge-path');
        const [x,y]={json.dumps(edge_point)};
        const base={{bubbles:true,cancelable:true,view:window,button:0,clientX:x,clientY:y}};
        path.dispatchEvent(new MouseEvent('click',base));
        return true
        """
    )
    harness.wait_for(
        automation,
        "return !!document.querySelector('.react-flow__edge.selected')",
        "edge selected",
    )
    automation.eval(
        """
        const edge=document.querySelector('.react-flow__edge');
        edge.focus();
        edge.dispatchEvent(new KeyboardEvent('keydown',{
          key:'F10',code:'F10',shiftKey:true,bubbles:true,cancelable:true,
        }));
        return true
        """
    )
    wait_menu(automation, "edge-context-menu", "edge-context-disconnect")
    automation.eval(
        "document.activeElement.dispatchEvent(new KeyboardEvent('keydown',"
        "{key:'Escape',code:'Escape',bubbles:true,cancelable:true}));return true"
    )
    wait_menu_closed(automation, "edge-context-menu")
    harness.wait_for(
        automation,
        "return document.activeElement?.classList.contains('react-flow__edge')",
        "edge menu focus restore",
    )

    ticket02.real_click(automation, f'[data-id="{text_node}"] .node-main-card')
    harness.wait_for(
        automation,
        "return !!document.querySelector('[data-testid=node-configuration-dock]')",
        "configuration dock",
    )
    automation.eval(
        f"""
        const node=document.querySelector('[data-id="{text_node}"]');
        const bounds=node.getBoundingClientRect();
        node.dispatchEvent(new MouseEvent('contextmenu',{{
          bubbles:true,cancelable:true,view:window,button:2,buttons:2,
          clientX:bounds.left+24,clientY:bounds.top+24,
        }}));
        return true
        """
    )
    wait_menu(automation, "node-context-menu", "node-context-edit")
    automation.eval(
        "document.activeElement.dispatchEvent(new KeyboardEvent('keydown',"
        "{key:'Escape',code:'Escape',bubbles:true,cancelable:true}));return true"
    )
    wait_menu_closed(automation, "node-context-menu")
    harness.wait_for(
        automation,
        "return !!document.querySelector('[data-testid=node-configuration-dock]')",
        "configuration remains after menu escape",
    )
    harness.close_config(automation)

    automation.eval(
        f"""
        const node=document.querySelector('[data-id="{text_node}"]');
        const bounds=node.getBoundingClientRect();
        node.dispatchEvent(new MouseEvent('contextmenu',{{
          bubbles:true,cancelable:true,view:window,button:2,buttons:2,
          clientX:bounds.left+24,clientY:bounds.top+24,
        }}));
        return true
        """
    )
    wait_menu(automation, "node-context-menu", "node-context-edit")
    ticket02.click(automation, "[data-testid=node-context-edit]")
    harness.wait_for(
        automation,
        "return !!document.querySelector('.text-editor-window') && "
        "!document.querySelector('[data-testid=node-context-menu]')",
        "editor takes focus from menu",
    )
    ticket02.close_editor(automation)

    harness.capture_window(automation, window, Path(screenshot))
    automation.menu("文件", "退出 Kurobako")
    return project, "Desktop Context Menu", None


def restart(automation, project, _renamed, _pending):
    harness.wait_for(
        automation,
        f"return !!document.querySelector('[data-testid=project-card-{project}]')",
        "project after restart",
    )
    automation.eval(
        f"document.querySelector('[data-testid=project-card-{project}]').click();return true"
    )
    harness.wait_for(
        automation,
        "return !!document.querySelector('.ticket-canvas')",
        "canvas after restart",
    )
    automation.menu("文件", "退出 Kurobako")


if __name__ == "__main__":
    raise SystemExit(harness.main("desktop-context-menu", flow, restart))
