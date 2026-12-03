#!/usr/bin/env python3
import importlib.util
import json
import sqlite3
import time
from pathlib import Path

import e2e_harness as harness


def load_ticket(name, filename):
    spec = importlib.util.spec_from_file_location(name, Path(__file__).with_name(filename))
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


ticket02 = load_ticket("ticket02", "e2e-ticket02.py")
ticket03 = load_ticket("ticket03", "e2e-ticket03.py")


def database_path(pid):
    environment = Path(f"/proc/{pid}/environ").read_bytes().split(b"\0")
    config_home = next(
        value.split(b"=", 1)[1].decode()
        for value in environment
        if value.startswith(b"XDG_CONFIG_HOME=")
    )
    return Path(config_home) / "Kurobako" / "kurobako.db"


def seed_node_lock(pid, project, node_id):
    now = int(time.time() * 1000)
    task_id = f"e2e-selection-lock-{now}"
    with sqlite3.connect(database_path(pid), timeout=5) as connection:
        connection.execute(
            """
            INSERT INTO generation_tasks(
              id,project_id,node_id,node_kind,status,provider_id,model_id,
              input_mode,prompt,params_json,remote_task_id,supports_cancel,
              progress,error_message,created_at,updated_at
            ) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
            """,
            (
                task_id,
                project,
                node_id,
                "text",
                "queued",
                "e2e-provider",
                "e2e-model",
                "text",
                "",
                "{}",
                "",
                0,
                0,
                "",
                now,
                now,
            ),
        )
        connection.commit()
    return task_id


def delete_task(pid, task_id):
    with sqlite3.connect(database_path(pid), timeout=5) as connection:
        connection.execute("DELETE FROM generation_tasks WHERE id=?", (task_id,))
        connection.commit()


def refresh_tasks(automation):
    ticket02.click(automation, "[data-testid=task-list-trigger]")
    harness.wait_for(
        automation,
        "return !!document.querySelector('[data-testid=task-list-popover]')",
        "task list open",
    )
    ticket02.click(automation, "[data-testid=task-list-trigger]")
    harness.wait_for(
        automation,
        "return !document.querySelector('[data-testid=task-list-popover]')",
        "task list close",
    )


def wait_node_lock(automation, node_id, locked):
    condition = "==='true'" if locked else "!=='true'"
    harness.wait_for(
        automation,
        f"const node=document.querySelector('[data-id=\"{node_id}\"] .canvas-node');"
        f"return node?.dataset.taskLocked{condition}",
        f"{'locked' if locked else 'unlocked'} selected node",
    )


def click_edge_with_control(automation, edge_id):
    point = automation.eval(
        f"""
        const edge=document.querySelector('.react-flow__edge[data-id="{edge_id}"]');
        const path=edge.querySelector('.react-flow__edge-path');
        const length=path.getTotalLength();
        const local=path.getPointAtLength(length/2);
        const screen=new DOMPoint(local.x,local.y).matrixTransform(path.getScreenCTM());
        window.dispatchEvent(new KeyboardEvent('keydown',{{
          key:'Control',code:'ControlLeft',ctrlKey:true,bubbles:true,cancelable:true,
        }}));
        await new Promise(resolve=>requestAnimationFrame(()=>
          requestAnimationFrame(resolve)
        ));
        path.dispatchEvent(new MouseEvent('click',{{
          bubbles:true,cancelable:true,view:window,button:0,ctrlKey:true,
          clientX:screen.x,clientY:screen.y,
        }}));
        await new Promise(resolve=>requestAnimationFrame(()=>
          requestAnimationFrame(resolve)
        ));
        window.dispatchEvent(new KeyboardEvent('keyup',{{
          key:'Control',code:'ControlLeft',bubbles:true,cancelable:true,
        }}));
        return [screen.x,screen.y]
        """
    )
    return point


def context_menu_selection_rect(automation):
    return automation.eval(
        """
        const rect=document.querySelector('.react-flow__nodesselection-rect');
        if(!rect)throw new Error('missing selection rectangle');
        const bounds=rect.getBoundingClientRect();
        const x=bounds.left+bounds.width/2;
        const y=bounds.top+bounds.height/2;
        const event=new MouseEvent('contextmenu',{
          bubbles:true,cancelable:true,view:window,button:2,buttons:2,
          clientX:x,clientY:y,
        });
        const dispatched=rect.dispatchEvent(event);
        return {dispatched,prevented:event.defaultPrevented};
        """
    )


def context_menu_selected_node(automation, node_id):
    return automation.eval(
        f"""
        const node=document.querySelector('[data-id="{node_id}"]');
        if(!node)throw new Error('missing selected node');
        const bounds=node.getBoundingClientRect();
        const event=new MouseEvent('contextmenu',{{
          bubbles:true,cancelable:true,view:window,button:2,buttons:2,
          clientX:bounds.left+24,clientY:bounds.top+24,
        }});
        const dispatched=node.dispatchEvent(event);
        return {{dispatched,prevented:event.defaultPrevented}};
        """
    )


def open_selection_menu_from_keyboard(automation, target):
    automation.eval(
        f"""
        const target={json.dumps(target)};
        const element=target==='selection'
          ? document.querySelector('.react-flow__nodesselection-rect')
          : document.querySelector('.ticket-canvas');
        if(!element)throw new Error('missing keyboard target '+target);
        element.focus();
        element.dispatchEvent(new KeyboardEvent('keydown',{{
          key:'F10',code:'F10',shiftKey:true,bubbles:true,cancelable:true,
        }}));
        return true
        """
    )


def wait_selection_menu(automation, focused_item=True):
    focused = (
        "document.activeElement?.getAttribute('data-testid')"
        "==='selection-context-delete'"
        if focused_item
        else "document.activeElement?.getAttribute('data-testid')"
        "==='selection-context-menu'"
    )
    try:
        harness.wait_for(
            automation,
            "return !!document.querySelector('[data-testid=selection-context-menu]') && "
            + focused,
            "selection menu focus",
        )
    except AssertionError as cause:
        state = automation.eval(
            """
            return {
              menu:!!document.querySelector('[data-testid=selection-context-menu]'),
              active:document.activeElement?.getAttribute('data-testid')
                || document.activeElement?.className || document.activeElement?.tagName,
              selectedNodes:document.querySelectorAll('.react-flow__node.selected').length,
              selectionRect:!!document.querySelector('.react-flow__nodesselection-rect'),
            }
            """
        )
        raise AssertionError(f"{cause}; state={state}") from cause


def selection_menu_label(automation):
    return automation.eval(
        "return document.querySelector('[data-testid=selection-context-delete]')"
        ".textContent.trim()"
    )


def close_menu(automation, menu_test_id="selection-context-menu"):
    automation.eval(
        "document.activeElement.dispatchEvent(new KeyboardEvent('keydown',"
        "{key:'Escape',bubbles:true,cancelable:true}));return true"
    )
    harness.wait_for(
        automation,
        f"return !document.querySelector('[data-testid={menu_test_id}]')",
        f"{menu_test_id} close",
    )


def edge_ids(automation):
    return automation.eval(
        "return [...document.querySelectorAll('.react-flow__edge')]"
        ".map(edge=>edge.dataset.id).sort()"
    )


def flow(automation, window, pid, screenshot):
    project = harness.create_project(automation, "Canvas Selection Menu")
    harness.wait_for(
        automation,
        "return !!document.querySelector('[data-testid=workspace]') && "
        "!!document.querySelector('.ticket-canvas')",
        "workspace canvas",
    )
    for index in range(4):
        ticket02.add_node(automation, "text")
        harness.wait_for(
            automation,
            f"return document.querySelectorAll('.react-flow__node').length==={index + 1}",
            f"text node {index + 1}",
        )
    node_ids = ticket02.node_ids(automation)
    assert len(node_ids) == 4, node_ids
    selected_nodes = node_ids[:2]
    associated_start, associated_end = node_ids[:2]
    independent_edge = f"{node_ids[2]}->{node_ids[3]}"

    ticket03.connect(automation, associated_start, associated_end)
    harness.wait_for(
        automation,
        "return document.querySelectorAll('.react-flow__edge').length===1",
        "associated edge",
    )
    ticket03.connect(automation, node_ids[2], node_ids[3])
    harness.wait_for(
        automation,
        "return document.querySelectorAll('.react-flow__edge').length===2",
        "independent edge",
    )

    lock_task = seed_node_lock(pid, project, selected_nodes[0])
    refresh_tasks(automation)
    wait_node_lock(automation, selected_nodes[0], True)

    ticket02.select_box(automation, selected_nodes)
    harness.wait_for(
        automation,
        "return document.querySelectorAll('.react-flow__node.selected').length===2 && "
        "!!document.querySelector('.react-flow__nodesselection-rect')",
        "box selection",
    )

    event = context_menu_selection_rect(automation)
    assert event == {"dispatched": False, "prevented": True}, event
    wait_selection_menu(automation, focused_item=False)
    assert selection_menu_label(automation) == "删除 2 个节点"
    assert automation.eval(
        "return document.querySelector('[data-testid=selection-context-delete]')"
        ".hasAttribute('data-disabled')"
    )
    close_menu(automation)
    harness.wait_for(
        automation,
        "return document.activeElement?.classList.contains('react-flow__nodesselection-rect')",
        "focus returns to selection rectangle",
    )

    delete_task(pid, lock_task)
    refresh_tasks(automation)
    wait_node_lock(automation, selected_nodes[0], False)

    open_selection_menu_from_keyboard(automation, "selection")
    wait_selection_menu(automation)
    assert selection_menu_label(automation) == "删除 2 个节点"
    assert not automation.eval(
        "return document.querySelector('[data-testid=selection-context-delete]')"
        ".hasAttribute('data-disabled')"
    )
    close_menu(automation)

    click_edge_with_control(automation, independent_edge)
    try:
        harness.wait_for(
            automation,
            f"return document.querySelector('.react-flow__edge[data-id=\"{independent_edge}\"]')"
            ".classList.contains('selected') && "
            "document.querySelectorAll('.react-flow__node.selected').length===2 && "
            "!document.querySelector('.react-flow__nodesselection-rect')",
            "independent edge with selected nodes",
        )
    except AssertionError as cause:
        state = automation.eval(
            f"""
            return {{
              edge:document.querySelector(
                '.react-flow__edge[data-id="{independent_edge}"]'
              )?.className.baseVal,
              selectedNodes:document.querySelectorAll('.react-flow__node.selected').length,
              selectionRect:!!document.querySelector('.react-flow__nodesselection-rect'),
            }}
            """
        )
        raise AssertionError(f"{cause}; state={state}") from cause

    open_selection_menu_from_keyboard(automation, "canvas")
    wait_selection_menu(automation)
    assert selection_menu_label(automation) == "删除 2 个节点、1 条连线"
    close_menu(automation)

    event = context_menu_selected_node(automation, selected_nodes[0])
    assert event == {"dispatched": False, "prevented": True}, event
    harness.wait_for(
        automation,
        "return !!document.querySelector('[data-testid=node-context-menu]') && "
        "document.activeElement?.getAttribute('data-testid')==='node-context-rename'",
        "selected node keeps node menu",
    )
    assert not automation.eval(
        "return !!document.querySelector('[data-testid=selection-context-menu]')"
    )
    assert automation.eval(
        "return document.querySelector('[data-testid=node-context-delete]')"
        ".textContent.trim()==='删除节点'"
    )
    close_menu(automation, "node-context-menu")
    harness.wait_for(
        automation,
        f"return document.activeElement===document.querySelector("
        f"'[data-id=\"{selected_nodes[0]}\"]')",
        "node menu returns focus to node",
    )
    assert automation.eval(
        "return document.querySelectorAll('.react-flow__node.selected').length===2"
    )

    open_selection_menu_from_keyboard(automation, "canvas")
    wait_selection_menu(automation)
    assert selection_menu_label(automation) == "删除 2 个节点、1 条连线"
    before_edges = edge_ids(automation)
    assert independent_edge in before_edges, before_edges
    ticket02.click(automation, "[data-testid=selection-context-delete]")
    harness.wait_for(
        automation,
        "return document.querySelectorAll('.react-flow__node').length===2 && "
        "document.querySelectorAll('.react-flow__edge').length===0",
        "selection delete",
    )

    ticket02.canvas_key(automation, "z", control=True)
    harness.wait_for(
        automation,
        "return document.querySelectorAll('.react-flow__node').length===4 && "
        "document.querySelectorAll('.react-flow__edge').length===2",
        "one-step selection undo",
    )
    assert edge_ids(automation) == before_edges

    harness.capture_window(automation, window, Path(screenshot))
    automation.menu("文件", "退出 Kurobako")
    return project, "Canvas Selection Menu", None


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
        "return document.querySelectorAll('.react-flow__node').length===4 && "
        "document.querySelectorAll('.react-flow__edge').length===2",
        "selection undo after restart",
    )
    automation.menu("文件", "退出 Kurobako")


if __name__ == "__main__":
    raise SystemExit(harness.main("canvas-selection-menu", flow, restart))
