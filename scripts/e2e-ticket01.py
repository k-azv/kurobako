#!/usr/bin/env python3
import json
import time
from pathlib import Path

import e2e_harness as harness
from e2e_harness import (
    Automation,
    assert_viewport,
    capture_scene,
    capture_window,
    create_project,
    pan_canvas,
    read_viewport,
    restore_from_tray,
    set_input,
    wait_for,
    wait_for_saved,
    window_visible,
)


def run_flow(automation: Automation, window: int, pid: int, screenshot: Path):
    project_name = f"E2E 项目 {time.strftime('%H%M%S')}"
    project_id = create_project(automation, project_name)
    initial = read_viewport(automation)
    assert_viewport(initial, (0.0, 0.0, 1.0), "initial viewport")
    verify_task_popover(automation)

    renamed = f"{project_name} 已重命名"
    set_input(automation, "project-name", renamed)
    automation.eval(
        "document.querySelector('[data-testid=\"project-name\"]').blur(); return true;"
    )
    wait_for_saved(automation)

    verify_concurrent_saves(automation, project_id, project_name)
    verify_save_retry(automation, project_id, project_name)
    verify_canvas_wheel(automation, project_id)

    pan_canvas(automation, 160, 90)
    wait_for(
        automation,
        "const w = document.querySelector('[data-testid=\"workspace\"]'); "
        "return Math.abs(Number(w.dataset.viewportX)) > 100 && "
        "Math.abs(Number(w.dataset.viewportY)) > 50;",
        "canvas pan",
    )

    automation.eval(
        "document.querySelector('[data-testid=\"zoom-in\"]').click(); return true;"
    )
    wait_for(
        automation,
        "return Number(document.querySelector('[data-testid=\"workspace\"]')"
        ".dataset.viewportZoom) > 1.1;",
        "canvas zoom",
    )
    wait_for_saved(automation)
    saved_viewport = read_viewport(automation)
    assert saved_viewport != initial, "pan and zoom did not change the viewport"
    verify_zoom_controls(automation)

    renamed = f"{project_name} 绑定更新"
    automation.eval(
        f"await window.mygo.call('Projects.RenameProject', {json.dumps(project_id)}, "
        f"{json.dumps(renamed)}); return true;"
    )
    wait_for(
        automation,
        "return document.querySelector('[data-testid=\"project-name\"]').value === "
        f"{json.dumps(renamed)};",
        "resourceChanged name synchronization",
    )
    saved_viewport = (235.0, -87.0, 1.4)
    automation.eval(
        f"await window.mygo.call('Projects.UpdateViewport', {json.dumps(project_id)}, "
        "{x: 235, y: -87, zoom: 1.4}); return true;"
    )
    wait_for(
        automation,
        "return true;",
        "resourceChanged viewport synchronization",
        condition=lambda: all(
            abs(actual - expected) < 0.01
            for actual, expected in zip(read_viewport(automation), saved_viewport)
        ),
    )
    wait_for(
        automation,
        "return document.querySelector('.react-flow__viewport').style.transform === "
        "'translate(235px, -87px) scale(1.4)';",
        "ReactFlow viewport synchronization",
    )
    wait_for_saved(automation)

    automation.eval("await window.mygo.window.close(); return true;")
    wait_for(
        automation,
        "return false;",
        "window hide",
        condition=lambda: window_visible(automation) is False,
    )
    assert automation.call("windows")["windows"], "window disappeared instead of hiding"

    restore_from_tray(pid, automation)
    wait_for(
        automation,
        "return true;",
        "window restore",
        condition=lambda: window_visible(automation) is True,
    )

    automation.eval(
        "document.querySelector('[data-testid=\"back-to-projects\"]').click(); return true;"
    )
    wait_for(
        automation,
        "return !!document.querySelector('[data-testid=\"project-list\"]')",
        "project list after returning",
    )
    project_card = automation.eval(
        f"""
        const card=document.querySelector(
          '[data-testid="project-card-{project_id}"]'
        );
        if(!card)throw new Error('missing project card');
        const cover=card.querySelector('.project-card-cover');
        const coverBounds=cover?.getBoundingClientRect();
        return {{
          cards:document.querySelectorAll('.project-grid .project-card').length,
          cover:!cover
            ? null
            : {{
                placeholder:cover.classList.contains(
                  'project-card-cover-placeholder'
                ),
                ratio:coverBounds.height
                  ? coverBounds.width/coverBounds.height
                  : 0,
              }},
          meta:card.querySelector('.project-card-meta')?.textContent.trim() ?? '',
        }}
        """
    )
    assert project_card["cards"] >= 1, project_card
    assert project_card["cover"] is not None, project_card
    assert project_card["cover"]["placeholder"], project_card
    assert abs(project_card["cover"]["ratio"] - 16 / 9) < 0.03, project_card
    assert project_card["meta"].endswith("节点 · 0 素材"), project_card

    renamed = verify_project_card_menu(automation, project_id, renamed)

    card_renamed = f"{renamed} 卡片重命名"
    automation.eval(
        f"""
        document.querySelector(
          '[data-testid="rename-project-{project_id}"]'
        ).click();
        return true
        """
    )
    wait_for(
        automation,
        f"return !!document.querySelector("
        f"'[data-testid=\"rename-project-input-{project_id}\"]')",
        "inline project rename input",
    )
    automation.eval(
        f"""
        const input=document.querySelector(
          '[data-testid="rename-project-input-{project_id}"]'
        );
        const setter=Object.getOwnPropertyDescriptor(
          HTMLInputElement.prototype,
          'value'
        ).set;
        setter.call(input,{json.dumps(card_renamed)});
        input.dispatchEvent(new Event('input',{{bubbles:true}}));
        await new Promise(resolve=>requestAnimationFrame(resolve));
        input.dispatchEvent(new KeyboardEvent('keydown',{{
          key:'Enter',code:'Enter',bubbles:true,cancelable:true,
        }}));
        return true
        """
    )
    wait_for(
        automation,
        f"return !document.querySelector("
        f"'[data-testid=\"rename-project-input-{project_id}\"]') && "
        f"document.querySelector("
        f"'[data-testid=\"project-card-{project_id}\"] .project-card-title')"
        f"?.textContent.trim()==={json.dumps(card_renamed)}",
        "inline project rename",
    )
    assert not automation.eval(
        "return !!document.querySelector('[data-testid=workspace]')"
    ), "inline rename entered the canvas"
    stored_card_name = automation.eval(
        f"return (await window.mygo.call("
        f"'Projects.GetProject',{json.dumps(project_id)})).name"
    )
    assert stored_card_name == card_renamed, stored_card_name
    renamed = card_renamed
    verify_project_card_open_guard(automation, project_id)
    automation.eval(
        "document.querySelector('[data-testid=\"back-to-projects\"]').click(); return true;"
    )
    wait_for(
        automation,
        "return !!document.querySelector('[data-testid=\"project-list\"]')",
        "project list after guarded open",
    )
    home_layout = automation.eval(
        f"""
        const button=document.querySelector(
          '[data-testid=new-project-button]'
        ).getBoundingClientRect();
        const card=document.querySelector(
          '[data-testid="project-card-{project_id}"]'
        ).getBoundingClientRect();
        return {{
          buttonWidth:button.width,
          buttonHeight:button.height,
          cardLeft:card.left,
          cardTop:card.top,
          viewportWidth:innerWidth,
          viewportHeight:innerHeight,
        }}
        """
    )
    assert home_layout["viewportWidth"] == 1280, home_layout
    assert home_layout["viewportHeight"] == 860, home_layout
    assert 32 <= home_layout["buttonHeight"] <= 34, home_layout
    assert 75 <= home_layout["buttonWidth"] <= 95, home_layout
    assert abs(home_layout["cardLeft"] - 34) < 1, home_layout
    assert abs(home_layout["cardTop"] - 83) < 1, home_layout
    card_hits = automation.eval(
        f"""
        const card=document.querySelector(
          '[data-testid="project-card-{project_id}"]'
        );
        const bounds=card.getBoundingClientRect();
        const cover=card.querySelector('.project-card-cover').getBoundingClientRect();
        const coverTarget=document.elementFromPoint(
          cover.left+cover.width/2, cover.top+cover.height/2
        );
        const bodyTarget=document.elementFromPoint(bounds.left+10, bounds.bottom-10);
        return [
          coverTarget?.getAttribute('data-testid') ?? '',
          bodyTarget?.getAttribute('data-testid') ?? '',
        ]
        """
    )
    expected_open = f"open-project-{project_id}"
    assert card_hits == [expected_open, expected_open], card_hits
    capture_scene(
        automation,
        window,
        "kurobako-scene-01-projects.png",
    )

    automation.eval(
        f"document.querySelector('[data-testid=\"open-project-{project_id}\"]')"
        ".click(); return true;"
    )
    wait_for(
        automation,
        "return !!document.querySelector('[data-testid=\"workspace\"]')",
        "reopened workspace",
    )
    wait_for_saved(automation)

    reopened_name = automation.eval(
        "return document.querySelector('[data-testid=\"project-name\"]').value;"
    )
    assert reopened_name == renamed, f"reopened name = {reopened_name!r}"
    assert_viewport(
        read_viewport(automation),
        saved_viewport,
        "reopened viewport",
    )

    capture_window(automation, window, screenshot)

    pan_canvas(automation, 64, 32)
    wait_for(
        automation,
        "return document.querySelector('[data-testid=\"save-status\"]')"
        ".dataset.state === 'pending';",
        "pending viewport before quit",
    )
    pending_viewport = read_viewport(automation)
    assert_viewport(
        pending_viewport,
        (
            saved_viewport[0] + 64,
            saved_viewport[1] + 32,
            saved_viewport[2],
        ),
        "viewport before quit",
    )

    automation.menu("文件", "退出 Kurobako")
    return project_id, renamed, pending_viewport


def verify_task_popover(automation: Automation):
    layout = automation.eval(
        """
        const project = document.querySelector('.project-hud').getBoundingClientRect();
        const task = document.querySelector('[data-testid="task-list-trigger"]').getBoundingClientRect();
        const style = getComputedStyle(document.querySelector('.project-hud'));
        return {
          projectTop: project.top,
          projectLeft: project.left,
          paddingTop: style.paddingTop,
          paddingLeft: style.paddingLeft,
          taskRight: task.right,
          viewportWidth: innerWidth,
        };
        """
    )
    assert abs(layout["projectTop"] - 16) < 2, f"HUD top = {layout['projectTop']}"
    assert abs(layout["projectLeft"] - 18) < 2, f"HUD left = {layout['projectLeft']}"
    assert abs(layout["taskRight"] - (layout["viewportWidth"] - 18)) < 2, (
        f"task HUD right = {layout['taskRight']}"
    )
    assert layout["paddingTop"] == "6px", layout
    assert layout["paddingLeft"] == "14px", layout

    wait_for(
        automation,
        "return !!document.querySelector('[data-testid=\"task-summary-idle\"]');",
        "task summary idle",
    )
    automation.eval(
        "document.querySelector('[data-testid=\"task-list-trigger\"]').click(); return true;"
    )
    wait_for(
        automation,
        "const popover = document.querySelector('[data-testid=\"task-list-popover\"]'); "
        "return !!popover && popover.textContent.includes('暂无任务记录') && "
        "!popover.textContent.includes('生成任务列表将在下一阶段接入') && "
        "popover.getBoundingClientRect().width > 0;",
        "task list empty popover",
    )
    automation.eval(
        "document.querySelector('[data-testid=\"task-list-trigger\"]').click(); return true;"
    )
    wait_for(
        automation,
        "return !document.querySelector('[data-testid=\"task-list-popover\"]');",
        "task list popover close",
    )


def verify_project_card_menu(automation: Automation, project_id: str, name: str) -> str:
    card_selector = f'[data-testid="project-card-{project_id}"]'
    open_selector = f'[data-testid="open-project-{project_id}"]'
    open_test_id = f"open-project-{project_id}"
    pointer = automation.eval(
        f"""
        const card=document.querySelector({json.dumps(card_selector)});
        if(!card)throw new Error('missing project card');
        const bounds=card.getBoundingClientRect();
        const x=bounds.left+bounds.width/2;
        const y=bounds.top+bounds.height/2;
        const target=document.elementFromPoint(x,y);
        if(!target||!card.contains(target)){{
          throw new Error('contextmenu target is obscured');
        }}
        const event=new MouseEvent('contextmenu',{{
          bubbles:true,cancelable:true,view:window,
          button:2,buttons:2,clientX:x,clientY:y,
        }});
        const dispatched=target.dispatchEvent(event);
        return {{dispatched,prevented:event.defaultPrevented}}
        """
    )
    assert pointer == {"dispatched": False, "prevented": True}, pointer
    wait_for(
        automation,
        "return !!document.querySelector('[data-testid=project-card-menu]') && "
        "document.activeElement?.getAttribute('data-testid')==='project-context-open'",
        "project card menu pointer focus",
    )
    automation.eval(
        "document.activeElement.dispatchEvent(new KeyboardEvent('keydown',"
        "{key:'Escape',code:'Escape',bubbles:true,cancelable:true}));return true"
    )
    wait_for(
        automation,
        "return !document.querySelector('[data-testid=project-card-menu]')",
        "project card menu pointer close",
    )
    wait_for(
        automation,
        f"return document.activeElement?.getAttribute('data-testid')==={json.dumps(open_test_id)}",
        "project card pointer focus restore",
    )

    automation.eval(
        f"""
        const open=document.querySelector({json.dumps(open_selector)});
        open.focus();
        open.dispatchEvent(new KeyboardEvent('keydown',{{
          key:'F10',code:'F10',shiftKey:true,bubbles:true,cancelable:true,
        }}));
        return true
        """
    )
    wait_for(
        automation,
        "return !!document.querySelector('[data-testid=project-card-menu]') && "
        "document.activeElement?.getAttribute('data-testid')==='project-context-open'",
        "project card menu keyboard focus",
    )
    geometry = automation.eval(
        f"""
        const popup=document.querySelector(
          '[data-testid=project-card-menu]'
        ).getBoundingClientRect();
        const card=document.querySelector({json.dumps(card_selector)}).getBoundingClientRect();
        return {{
          popupLeft:popup.left,
          popupTop:popup.top,
          popupRight:popup.right,
          popupBottom:popup.bottom,
          cardLeft:card.left,
          cardBottom:card.bottom,
          viewportWidth:innerWidth,
          viewportHeight:innerHeight,
        }}
        """
    )
    assert abs(geometry["popupLeft"] - geometry["cardLeft"]) < 2, geometry
    assert geometry["popupTop"] >= geometry["cardBottom"], geometry
    assert geometry["popupRight"] <= geometry["viewportWidth"], geometry
    assert geometry["popupBottom"] <= geometry["viewportHeight"], geometry

    automation.eval(
        "document.activeElement.dispatchEvent(new KeyboardEvent('keydown',"
        "{key:'ArrowDown',code:'ArrowDown',bubbles:true,cancelable:true}));return true"
    )
    wait_for(
        automation,
        "return document.activeElement?.getAttribute('data-testid')==='project-context-rename'",
        "project card menu rename focus",
    )
    automation.eval(
        "document.activeElement.dispatchEvent(new KeyboardEvent('keydown',"
        "{key:'Enter',code:'Enter',bubbles:true,cancelable:true}));return true"
    )
    wait_for(
        automation,
        f"return document.activeElement?.getAttribute('data-testid')==="
        f"{json.dumps(f'rename-project-input-{project_id}')} && "
        "!document.querySelector('[data-testid=project-card-menu]')",
        "project card menu rename focus handoff",
    )

    cancelled = f"{name} 已取消"
    set_input(automation, f"rename-project-input-{project_id}", cancelled)
    automation.eval(
        "document.activeElement.dispatchEvent(new KeyboardEvent('keydown',"
        "{key:'Escape',code:'Escape',bubbles:true,cancelable:true}));return true"
    )
    wait_for(
        automation,
        f"return !document.querySelector("
        f"'[data-testid=\"rename-project-input-{project_id}\"]') && "
        f"document.querySelector({json.dumps(card_selector + ' .project-card-title')})"
        f"?.textContent.trim()==={json.dumps(name)}",
        "project card menu rename cancel",
    )
    stored = automation.eval(
        f"return (await window.mygo.call('Projects.GetProject',{json.dumps(project_id)})).name"
    )
    assert stored == name, stored

    automation.eval(
        f"""
        const card=document.querySelector({json.dumps(card_selector)});
        const bounds=card.getBoundingClientRect();
        card.dispatchEvent(new MouseEvent('contextmenu',{{
          bubbles:true,cancelable:true,view:window,button:2,buttons:2,
          clientX:bounds.left+bounds.width/2,clientY:bounds.top+bounds.height/2,
        }}));
        return true
        """
    )
    wait_for(
        automation,
        "return !!document.querySelector('[data-testid=project-card-menu]')",
        "project card menu reopen",
    )
    automation.eval(
        "document.querySelector('[data-testid=project-context-rename]').click();return true"
    )
    wait_for(
        automation,
        f"return document.activeElement?.getAttribute('data-testid')==="
        f"{json.dumps(f'rename-project-input-{project_id}')} && "
        "!document.querySelector('[data-testid=project-card-menu]')",
        "project card menu rename input",
    )
    native = automation.eval(
        f"""
        const input=document.querySelector(
          '[data-testid="rename-project-input-{project_id}"]'
        );
        const bounds=input.getBoundingClientRect();
        const event=new MouseEvent('contextmenu',{{
          bubbles:true,cancelable:true,view:window,button:2,buttons:2,
          clientX:bounds.left+4,clientY:bounds.top+bounds.height/2,
        }});
        const dispatched=input.dispatchEvent(event);
        return {{
          dispatched,
          prevented:event.defaultPrevented,
          menu:!!document.querySelector('[data-testid=project-card-menu]'),
        }}
        """
    )
    assert native == {"dispatched": True, "prevented": False, "menu": False}, native

    menu_renamed = f"{name} 菜单重命名"
    set_input(automation, f"rename-project-input-{project_id}", menu_renamed)
    automation.eval(
        "document.activeElement.dispatchEvent(new KeyboardEvent('keydown',"
        "{key:'Enter',code:'Enter',bubbles:true,cancelable:true}));return true"
    )
    wait_for(
        automation,
        f"return !document.querySelector("
        f"'[data-testid=\"rename-project-input-{project_id}\"]') && "
        f"document.querySelector({json.dumps(card_selector + ' .project-card-title')})"
        f"?.textContent.trim()==={json.dumps(menu_renamed)}",
        "project card menu rename commit",
    )
    return menu_renamed


def verify_project_card_open_guard(automation: Automation, project_id: str):
    card_selector = f'[data-testid="project-card-{project_id}"]'
    automation.eval(
        """
        const handler=window.webkit.messageHandlers.mygo;
        const original=handler.postMessage;
        window.e2eOpen={handler,original,calls:[],releases:[]};
        handler.postMessage=function(message){
          const payload=JSON.parse(message.slice(message.indexOf('{')));
          if(payload.m==='Projects.GetProject'){
            window.e2eOpen.calls.push(payload.a[0]);
            window.e2eOpen.releases.push(()=>original.call(handler,message));
            return;
          }
          return original.call(handler,message);
        };
        return true;
        """
    )
    try:
        automation.eval(
            f"""
            const card=document.querySelector({json.dumps(card_selector)});
            const bounds=card.getBoundingClientRect();
            card.dispatchEvent(new MouseEvent('contextmenu',{{
              bubbles:true,cancelable:true,view:window,button:2,buttons:2,
              clientX:bounds.left+bounds.width/2,clientY:bounds.top+bounds.height/2,
            }}));
            return true
            """
        )
        wait_for(
            automation,
            "return !!document.querySelector('[data-testid=project-card-menu]')",
            "project card open menu",
        )
        automation.eval(
            "document.querySelector('[data-testid=project-context-open]').click();return true"
        )
        wait_for(
            automation,
            "return window.e2eOpen.calls.length===1 && "
            f"document.querySelector({json.dumps(card_selector)})"
            ".getAttribute('aria-busy')==='true'",
            "project card opening",
        )
        automation.eval(
            f"""
            const card=document.querySelector({json.dumps(card_selector)});
            const bounds=card.getBoundingClientRect();
            card.dispatchEvent(new MouseEvent('contextmenu',{{
              bubbles:true,cancelable:true,view:window,button:2,buttons:2,
              clientX:bounds.left+bounds.width/2,clientY:bounds.top+bounds.height/2,
            }}));
            return true
            """
        )
        wait_for(
            automation,
            "return !!document.querySelector('[data-testid=project-card-menu]')",
            "project card open menu while opening",
        )
        automation.eval(
            "document.querySelector('[data-testid=project-context-open]').click();return true"
        )
        wait_for(
            automation,
            "return window.e2eOpen.calls.length===1",
            "project card opening guard",
        )
        calls = automation.eval("return window.e2eOpen.calls")
        assert calls == [project_id], calls
        automation.eval("window.e2eOpen.releases.shift()();return true")
        wait_for(
            automation,
            "return !!document.querySelector('[data-testid=\"workspace\"]')",
            "project card open result",
        )
        wait_for_saved(automation)
    finally:
        automation.eval(
            "window.e2eOpen.handler.postMessage=window.e2eOpen.original; "
            "window.e2eOpen.releases.forEach(resolve=>resolve()); "
            "delete window.e2eOpen; return true;"
        )


def verify_canvas_wheel(automation: Automation, project_id: str):
    def wheel(**options):
        return automation.eval(
            "const pane = document.querySelector('.react-flow__pane');"
            "return pane.dispatchEvent(new WheelEvent('wheel', "
            f"{json.dumps({'bubbles': True, 'cancelable': True, **options})}));"
        )

    def check_pan(dx, dy, label, **options):
        x, y, zoom = read_viewport(automation)
        expected = (x + dx, y + dy, zoom)
        assert wheel(**options) is False, f"{label} was not consumed"
        rendered = automation.eval(
            "const viewport = document.querySelector('.react-flow__viewport'); "
            "const matrix = new DOMMatrix(getComputedStyle(viewport).transform); "
            "return [matrix.e, matrix.f, matrix.a];"
        )
        assert_viewport(rendered, expected, label)
        assert_viewport(read_viewport(automation), expected, f"{label} in Workspace")
        wait_for_saved(automation)
        saved = automation.eval(
            "const project = await window.mygo.call('Projects.GetProject', "
            f"{json.dumps(project_id)}); "
            "return [project.viewport.x, project.viewport.y, project.viewport.zoom];"
        )
        assert_viewport(saved, expected, f"{label} persisted")

    check_pan(-40, 0, "Shift wheel with horizontal delta", shiftKey=True, deltaX=80)
    check_pan(40, 0, "Shift wheel with vertical delta", shiftKey=True, deltaY=-80)
    check_pan(0, 30, "plain wheel pan", deltaY=-60)
    check_pan(-20, -30, "two-axis wheel pan", deltaX=40, deltaY=60)

    _, _, zoom = read_viewport(automation)
    assert wheel(ctrlKey=True, deltaY=-40) is False
    wait_for(
        automation,
        "return true;",
        "Ctrl wheel zoom",
        condition=lambda: read_viewport(automation)[2] > zoom,
    )
    wait_for_saved(automation)


def verify_zoom_controls(automation: Automation):
    before = read_viewport(automation)
    automation.eval(
        "document.querySelector('[data-testid=\"zoom-out\"]').click(); return true;"
    )
    wait_for(
        automation,
        "return Number(document.querySelector('[data-testid=\"workspace\"]')"
        f".dataset.viewportZoom) < {before[2] - 0.02};",
        "zoom out control",
    )
    wait_for_saved(automation)

    automation.eval(
        "document.querySelector('[data-testid=\"zoom-level\"]').click(); return true;"
    )
    wait_for(
        automation,
        "return Math.abs(Number(document.querySelector('[data-testid=\"workspace\"]')"
        ".dataset.viewportZoom) - 1) < 0.01;",
        "zoom level reset",
    )
    wait_for_saved(automation)
    readout = automation.eval(
        "return document.querySelector('[data-testid=\"zoom-level\"]').textContent.trim();"
    )
    assert readout == "100%", f"zoom readout = {readout!r}"

    automation.eval(
        "document.querySelector('[data-testid=\"zoom-in\"]').click(); return true;"
    )
    wait_for(
        automation,
        "return Number(document.querySelector('[data-testid=\"workspace\"]')"
        ".dataset.viewportZoom) > 1.1;",
        "zoom in before fit",
    )
    wait_for_saved(automation)

    placement = automation.eval(
        """
        const rect = document.querySelector('[data-testid="canvas-zoom-controls"]').getBoundingClientRect();
        return {left: rect.left, bottom: rect.bottom, height: innerHeight};
        """
    )
    assert placement["left"] < 220, f"zoom bar left = {placement['left']}"
    assert placement["bottom"] > placement["height"] - 120, (
        f"zoom bar bottom = {placement['bottom']}"
    )

    fit_before = read_viewport(automation)
    automation.eval(
        "document.querySelector('[data-testid=\"zoom-fit\"]').click(); return true;"
    )
    time.sleep(0.35)
    assert_viewport(read_viewport(automation), fit_before, "fit view on empty canvas")

    automation.eval(
        "document.querySelector('[data-testid=\"zoom-level\"]').click(); return true;"
    )
    wait_for(
        automation,
        "return Math.abs(Number(document.querySelector('[data-testid=\"workspace\"]')"
        ".dataset.viewportZoom) - 1) < 0.01;",
        "zoom level after fit",
    )
    wait_for_saved(automation)


def verify_save_retry(automation: Automation, project_id: str, name: str):
    set_input(automation, "project-name", "")
    automation.eval(
        "document.querySelector('[data-testid=\"project-name\"]').blur(); return true;"
    )
    wait_for(
        automation,
        "const status = document.querySelector('[data-testid=\"save-status\"]'); "
        "return status?.dataset.state === 'error' && "
        "!!document.querySelector('[data-testid=\"retry-save\"]');",
        "save error with retry",
    )

    retried = f"{name} 重试成功"
    set_input(
        automation,
        "project-name",
        retried,
        "document.querySelector('[data-testid=\"retry-save\"]').click();",
    )
    wait_for_saved(automation)
    stored = automation.eval(
        f"return (await window.mygo.call('Projects.GetProject', {json.dumps(project_id)})).name;"
    )
    assert stored == retried, f"retried name = {stored!r}, want {retried!r}"


def verify_concurrent_saves(automation: Automation, project_id: str, name: str):
    automation.eval(
        """
        const handler = window.webkit.messageHandlers.mygo;
        const original = handler.postMessage;
        window.e2eSave = {handler, original, releases: [], calls: []};
        handler.postMessage = function(message) {
          const payload = JSON.parse(message.slice(message.indexOf('{')));
          if (payload.m === 'Projects.RenameProject') {
            window.e2eSave.calls.push(payload.a[1]);
            window.e2eSave.releases.push(() => original.call(handler, message));
            return;
          }
          return original.call(handler, message);
        };
        return true;
        """
    )
    first = f"{name} 保存中"
    latest = f"{name} 最新输入"
    try:
        set_input(automation, "project-name", first)
        automation.eval(
            "window.e2eSave.first = window.kurobakoFlushPending(); return true;"
        )
        wait_for(automation, "return window.e2eSave.releases.length === 1;", "held rename response")
        set_input(automation, "project-name", latest)
        automation.eval("window.e2eSave.releases.shift()(); return true;")
        wait_for(automation, "return window.e2eSave.releases.length === 1;", "latest rename request")
        actual = automation.eval(
            "return document.querySelector('[data-testid=\"project-name\"]').value;"
        )
        assert actual == latest, f"input during save = {actual!r}, want {latest!r}"
        automation.eval(
            "window.e2eSave.concurrent = Promise.all([window.e2eSave.first, "
            "window.kurobakoFlushPending(), window.kurobakoFlushPending()])"
            ".then(() => { window.e2eSave.done = true; }); "
            "window.e2eSave.releases.shift()(); return true;"
        )
        wait_for(automation, "return window.e2eSave.done === true;", "concurrent flush completion")
        wait_for_saved(automation)
        stored = automation.eval(
            f"return (await window.mygo.call('Projects.GetProject', {json.dumps(project_id)})).name;"
        )
        assert stored == latest, f"stored concurrent name = {stored!r}, want {latest!r}"
        calls = automation.eval("return window.e2eSave.calls;")
        assert calls == [first, latest], f"rename calls = {calls!r}"
    finally:
        automation.eval(
            "window.e2eSave.handler.postMessage = window.e2eSave.original; "
            "window.e2eSave.releases.forEach(resolve => resolve()); "
            "delete window.e2eSave; return true;"
        )


def verify_restart(automation: Automation, project_id: str, name: str, viewport):
    wait_for(
        automation,
        f"return !!document.querySelector('[data-testid=\"project-card-{project_id}\"]')",
        "persisted project after restart",
    )
    automation.eval(
        f"document.querySelector('[data-testid=\"open-project-{project_id}\"]')"
        ".click(); return true;"
    )
    wait_for(
        automation,
        "return !!document.querySelector('[data-testid=\"workspace\"]')",
        "reopened workspace after restart",
    )
    wait_for_saved(automation)
    reopened_name = automation.eval(
        "return document.querySelector('[data-testid=\"project-name\"]').value;"
    )
    assert reopened_name == name, f"name after restart = {reopened_name!r}"
    assert_viewport(read_viewport(automation), viewport, "viewport after restart")
    automation.menu("文件", "退出 Kurobako")


if __name__ == "__main__":
    raise SystemExit(harness.main("ticket01", run_flow, verify_restart))
