#!/usr/bin/env python3
import base64
import json
import time
from pathlib import Path

import e2e_harness as support


def click(automation, selector, *, detail=1, control=False, shift=False):
    automation.eval(
        f"""
        const element=document.querySelector({json.dumps(selector)});
        if(!element)throw new Error('missing '+{json.dumps(selector)});
        const bounds=element.getBoundingClientRect();
        const options={{
          bubbles:true,cancelable:true,view:window,button:0,
          clientX:bounds.left+bounds.width/2,
          clientY:bounds.top+bounds.height/2,
          detail:{detail},ctrlKey:{str(control).lower()},shiftKey:{str(shift).lower()},
        }};
        element.dispatchEvent(new MouseEvent('click',options));
        return true;
        """
    )


def real_click(automation, selector, *, detail=1):
    automation.eval(
        f"""
        const element=document.querySelector({json.dumps(selector)});
        const bounds=element.getBoundingClientRect();
        const centerX=bounds.left+bounds.width/2,centerY=bounds.top+bounds.height/2;
        const target=document.elementFromPoint(centerX,centerY);
        if(!target||!target.closest({json.dumps(selector)}))throw new Error('click target obscured');
        const base={{bubbles:true,cancelable:true,view:window,button:0,clientX:centerX,clientY:centerY,detail:{detail}}};
        target.dispatchEvent(new PointerEvent('pointerdown',{{...base,pointerId:1,pointerType:'mouse',isPrimary:true,buttons:1}}));
        target.dispatchEvent(new MouseEvent('mousedown',{{...base,buttons:1}}));
        target.dispatchEvent(new PointerEvent('pointerup',{{...base,pointerId:1,pointerType:'mouse',isPrimary:true}}));
        target.dispatchEvent(new MouseEvent('mouseup',base));
        target.dispatchEvent(new MouseEvent('click',base));
        return true
        """
    )


def open_add_menu(automation):
    click(automation, "[data-testid=toolbar-add]")
    support.wait_for(
        automation,
        "return !!document.querySelector('[data-testid=add-text]')",
        "create menu",
    )


def add_node(automation, kind):
    open_add_menu(automation)
    click(automation, f"[data-testid=add-{kind}]")


def open_node_editor(automation, node_id):
    automation.eval(
        f"""
        const node=document.querySelector('[data-id="{node_id}"]');
        const bounds=node.getBoundingClientRect();
        node.dispatchEvent(new MouseEvent('dblclick',{{
          bubbles:true,cancelable:true,view:window,detail:2,
          clientX:bounds.left+24,clientY:bounds.top+24,
        }}));
        return true;
        """
    )
    support.wait_for(
        automation,
        "return !!document.querySelector('.text-editor-window .tiptap')",
        "Tiptap editor",
    )


def type_in_editor(automation, text):
    automation.eval(
        f"""
        const editor=document.querySelector('.text-editor-window .tiptap');
        editor.focus();
        const selection=window.getSelection();
        const range=document.createRange();
        range.selectNodeContents(editor);
        range.collapse(false);
        selection.removeAllRanges();
        selection.addRange(range);
        document.execCommand('insertText',false,{json.dumps(text)});
        return true;
        """
    )


def replace_editor_text(automation, text):
    automation.eval(
        f"""
        const editor=document.querySelector('.text-editor-window .tiptap');
        editor.focus();
        document.execCommand('selectAll');
        document.execCommand('insertText',false,{json.dumps(text)});
        return true;
        """
    )


def editor_clear_and_insert_nested_markdown(automation):
    automation.eval(
        f"""
        const editor=document.querySelector('.text-editor-window .tiptap');
        const settle=()=>new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)));
        const type=async(text)=>{{
          editor.focus();
          document.execCommand('insertText',false,text);
          await settle();
        }};
        const press=async(key,extra={{}})=>{{
          editor.dispatchEvent(new KeyboardEvent('keydown',{{
            key,code:key,keyCode:key==='Enter'?13:9,which:key==='Enter'?13:9,
            bubbles:true,cancelable:true,...extra,
          }}));
          await settle();
        }};
        editor.focus();
        editor.dispatchEvent(new KeyboardEvent('keydown',{{
          key:'a',code:'KeyA',keyCode:65,ctrlKey:true,bubbles:true,cancelable:true,
        }}));
        await settle();
        await type('一级');
        document.querySelector('[aria-label=项目列表]').click();
        await settle();
        await press('Enter');
        await type('二级');
        await press('Tab');
        await press('Enter');
        await press('Tab',{{shiftKey:true}});
        await press('Enter');
        await type('5.');
        await type(' ');
        await type('第五');
        await press('Enter');
        await type('第六');
        return true
        """
    )


def editor_insert_loose_list(automation):
    automation.eval(
        """
        const editor=document.querySelector('.text-editor-window .tiptap');
        const settle=()=>new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)));
        editor.focus();
        editor.dispatchEvent(new KeyboardEvent('keydown',{
          key:'a',code:'KeyA',keyCode:65,ctrlKey:true,bubbles:true,cancelable:true,
        }));
        await settle();
        const clipboard=new DataTransfer();
        clipboard.setData('text/html','<ol><li><p>第一项</p></li><li><p>第二项</p><ul><li><p>子项</p></li></ul></li></ol>');
        clipboard.setData('text/plain','1. 第一项\\n\\n2. 第二项\\n\\n   - 子项');
        const event=new ClipboardEvent('paste',{bubbles:true,cancelable:true,clipboardData:clipboard});
        editor.dispatchEvent(event);
        await settle();
        if(!event.defaultPrevented)throw new Error('loose list paste was not handled');
        return true
        """
    )


def editor_key(automation, key, *, control=False):
    automation.eval(
        f"""
        const editor=document.querySelector('.text-editor-window .tiptap');
        editor.dispatchEvent(new KeyboardEvent('keydown',{{
          key:{json.dumps(key)},code:{json.dumps('KeyZ' if key.lower()=='z' else '')},
          ctrlKey:{str(control).lower()},metaKey:false,
          bubbles:true,cancelable:true,
        }}));
        return true;
        """
    )


def canvas_key(automation, key, *, control=False):
    automation.eval(
        f"""
        const canvas=document.querySelector('.ticket-canvas');
        canvas.focus();
        canvas.dispatchEvent(new KeyboardEvent('keydown',{{
          key:{json.dumps(key)},ctrlKey:{str(control).lower()},
          bubbles:true,cancelable:true,
        }}));
        return true;
        """
    )


def node_ids(automation):
    return automation.eval(
        "return [...document.querySelectorAll('.react-flow__node')].map(element=>element.dataset.id)"
    )


def get_node(automation, node_id):
    return automation.eval(
        f"return await window.mygo.call('Nodes.GetNode',{json.dumps(node_id)})"
    )


def close_editor(automation):
    click(automation, "[data-testid=close-text-editor]")
    support.wait_for(
        automation,
        "return !document.querySelector('.text-editor-window')",
        "editor close",
    )


def open_config(automation, node_id):
    real_click(automation, f'[data-id="{node_id}"] .node-main-card')
    support.wait_for(
        automation,
        f"return document.querySelector('[data-testid=node-configuration-dock]')?.dataset.nodeId==={json.dumps(node_id)}",
        "node configuration",
    )
    support.wait_for(
        automation,
        "return !document.querySelector('[aria-label=节点类型]')?.disabled",
        "editable node type",
    )


def open_config_dock(automation, node_id):
    real_click(automation, f'[data-id="{node_id}"] .node-main-card')
    support.wait_for(
        automation,
        f"return document.querySelector('[data-testid=node-configuration-dock]')"
        f"?.dataset.nodeId==={json.dumps(node_id)}",
        "drag configuration dock",
    )


close_config_dock = support.close_config


def select_option(automation, trigger, label):
    click(automation, trigger)
    support.wait_for(
        automation,
        f"return [...document.querySelectorAll('[role=option]')].some(value=>value.textContent.trim()==={json.dumps(label)})",
        f"option {label}",
    )
    automation.eval(
        f"""
        const option=[...document.querySelectorAll('[role=option]')]
          .find(value=>value.textContent.trim()==={json.dumps(label)});
        option.click();
        return true
        """
    )


def capture_layout_events(automation):
    automation.eval(
        """
        window.__layoutEvents=[];
        window.__stopLayoutEvents=window.mygo.on('resourceChanged',event=>{
          if(event.resource==='canvas-layout'||event.resource==='project'){
            window.__layoutEvents.push(event);
          }
        });
        return true;
        """
    )


def assert_layout_event(automation, project_id, node_id):
    support.wait_for(
        automation,
        "return window.__layoutEvents.length>0",
        "layout notification",
    )
    events = automation.eval(
        """
        window.__stopLayoutEvents();
        const events=window.__layoutEvents;
        delete window.__stopLayoutEvents;
        delete window.__layoutEvents;
        return events;
        """
    )
    assert events == [{
        "resource": "canvas-layout",
        "id": project_id,
        "kind": "updated",
        "layout": {"node_ids": [node_id]},
    }], events


def drag_node(automation, node_id, delta_x, delta_y, inspect=None):
    automation.eval(
        f"""
        const node=document.querySelector('[data-id="{node_id}"]');
        const bounds=node.getBoundingClientRect();
        const pointerX=bounds.left+24,pointerY=bounds.top+24;
        const base={{bubbles:true,cancelable:true,view:window,button:0}};
        node.dispatchEvent(new MouseEvent('mousedown',{{...base,buttons:1,clientX:pointerX,clientY:pointerY}}));
        window.dispatchEvent(new MouseEvent('mousemove',{{...base,buttons:1,clientX:pointerX+4,clientY:pointerY+4}}));
        await new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)));
        window.dispatchEvent(new MouseEvent('mousemove',{{...base,buttons:1,clientX:pointerX+{delta_x},clientY:pointerY+{delta_y}}}));
        await new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)));
        return true;
        """
    )
    if inspect is not None:
        inspect()
    automation.eval(
        f"""
        const node=document.querySelector('[data-id="{node_id}"]');
        const bounds=node.getBoundingClientRect();
        const pointerX=bounds.left+24,pointerY=bounds.top+24;
        const base={{bubbles:true,cancelable:true,view:window,button:0}};
        window.dispatchEvent(new MouseEvent('mouseup',{{...base,buttons:0,clientX:pointerX,clientY:pointerY}}));
        await new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)));
        return true;
        """
    )


def z_index(automation, node_id):
    return automation.eval(
        f"return Number(getComputedStyle(document.querySelector('[data-id=\"{node_id}\"]')).zIndex)"
    )


def drag_node_multistep(automation, node_id, delta_x, delta_y, steps=10):
    state = automation.eval(
        f"""
        const node=document.querySelector('[data-id="{node_id}"]');
        const card=node.querySelector('.node-main-card');
        if(!card)throw new Error('missing draggable card');
        const bounds=card.getBoundingClientRect();
        const startX=bounds.left+28,startY=bounds.top+26;
        const hit=document.elementFromPoint(startX,startY);
        if(!hit||!hit.closest('[data-id="{node_id}"] .node-main-card')){{
          throw new Error('drag target obscured');
        }}
        const base={{
          bubbles:true,cancelable:true,view:window,button:0,
          pointerId:31,pointerType:'mouse',isPrimary:true,
        }};
        hit.dispatchEvent(new PointerEvent('pointerdown',{{
          ...base,buttons:1,clientX:startX,clientY:startY,
        }}));
        hit.dispatchEvent(new MouseEvent('mousedown',{{
          ...base,buttons:1,clientX:startX,clientY:startY,
        }}));
        window.__kurobakoDrag={{
          nodeID:{json.dumps(node_id)},
          startX,startY,
          endX:startX+{float(delta_x)},
          endY:startY+{float(delta_y)},
        }};
        const positions=[];
        const docks=[];
        for(let step=1;step<={steps};step++){{
          const previous=node.getBoundingClientRect();
          window.dispatchEvent(new MouseEvent('mousemove',{{
            ...base,buttons:1,
            clientX:startX+{float(delta_x)}*step/{steps},
            clientY:startY+{float(delta_y)}*step/{steps},
          }}));
          await new Promise(resolve=>requestAnimationFrame(()=>
            requestAnimationFrame(resolve)
          ));
          let current=node.getBoundingClientRect();
          // React Flow may commit a move after these frames. The first move can be consumed
          // by the drag threshold, so only subsequent samples wait for a rendered position.
          const renderDeadline=performance.now()+250;
          while(step>1 && current.left===previous.left && current.top===previous.top &&
                performance.now()<renderDeadline){{
            await new Promise(resolve=>requestAnimationFrame(resolve));
            current=node.getBoundingClientRect();
          }}
          positions.push({{
            left:current.left,top:current.top,
            width:current.width,height:current.height,
          }});
          const currentDock=document.querySelector(
            '[data-testid=node-configuration-dock]'
          );
          docks.push({{
            present:!!currentDock,
            nodeID:currentDock?.dataset.nodeId??null,
            suspended:currentDock?.dataset.suspended??null,
            visibility:currentDock
              ? getComputedStyle(currentDock).visibility
              : null,
          }});
        }}
        return {{
          positions,
          docks,
          start:{{
            left:bounds.left,top:bounds.top,
            width:bounds.width,height:bounds.height,
          }},
        }}
        """
    )
    for dock in state["docks"]:
        assert dock["present"], state
        assert dock["nodeID"] == node_id, state
        assert dock["suspended"] == "true", state
        assert dock["visibility"] == "hidden", state
    start = state["start"]
    positions = state["positions"]
    assert len(positions) == steps, positions
    final = positions[-1]
    assert abs(final["left"] - (start["left"] + delta_x)) < 24, state
    assert abs(final["top"] - (start["top"] + delta_y)) < 24, state
    for previous, current in zip(positions, positions[1:]):
        step_x = current["left"] - previous["left"]
        step_y = current["top"] - previous["top"]
        if abs(delta_x) > 0.01:
            direction = 1 if delta_x > 0 else -1
            assert step_x * direction >= -0.5, (previous, current)
            assert abs(step_x) <= abs(delta_x) / steps + 24, (
                previous,
                current,
            )
        if abs(delta_y) > 0.01:
            direction = 1 if delta_y > 0 else -1
            assert step_y * direction >= -0.5, (previous, current)
            assert abs(step_y) <= abs(delta_y) / steps + 24, (
                previous,
                current,
            )

    released = automation.eval(
        f"""
        const state=window.__kurobakoDrag;
        const node=document.querySelector('[data-id="{node_id}"]');
        if(!state||state.nodeID!=={json.dumps(node_id)}||!node){{
          throw new Error('missing drag state');
        }}
        const before=node.getBoundingClientRect();
        const base={{
          bubbles:true,cancelable:true,view:window,button:0,
          pointerId:31,pointerType:'mouse',isPrimary:true,
        }};
        window.dispatchEvent(new MouseEvent('mouseup',{{
          ...base,buttons:0,clientX:state.endX,clientY:state.endY,
        }}));
        window.dispatchEvent(new PointerEvent('pointerup',{{
          ...base,buttons:0,clientX:state.endX,clientY:state.endY,
        }}));
        await new Promise(resolve=>requestAnimationFrame(()=>
          requestAnimationFrame(resolve)
        ));
        const after=node.getBoundingClientRect();
        delete window.__kurobakoDrag;
        return {{
          before:{{left:before.left,top:before.top}},
          after:{{left:after.left,top:after.top}},
        }}
        """
    )
    assert abs(released["before"]["left"] - final["left"]) < 1.5, (
        released,
        final,
    )
    assert abs(released["before"]["top"] - final["top"]) < 1.5, (
        released,
        final,
    )
    assert abs(released["after"]["left"] - released["before"]["left"]) < 1.5, (
        released,
    )
    assert abs(released["after"]["top"] - released["before"]["top"]) < 1.5, (
        released,
    )
    support.wait_for(
        automation,
        f"""const dock=document.querySelector(
          '[data-testid=node-configuration-dock]'
        );
        return dock?.dataset.nodeId==={json.dumps(node_id)} &&
          dock.dataset.suspended==='false' &&
          getComputedStyle(dock).visibility==='visible'""",
        "configuration after drag",
    )
    support.wait_for(
        automation,
        f"""
        const node=document.querySelector('[data-id="{node_id}"]')
          .getBoundingClientRect();
        const dock=document.querySelector(
          '[data-testid=node-configuration-dock]'
        ).getBoundingClientRect();
        const topGap=dock.top-node.bottom;
        const bottomGap=node.top-dock.bottom;
        return Math.abs(
          (dock.left+dock.width/2)-(node.left+node.width/2)
        )<1.5 && (
          Math.abs(topGap-12)<1.5 || Math.abs(bottomGap-12)<1.5
        );
        """,
        "configuration anchored after drag",
    )
    geometry = automation.eval(
        f"""
        const node=document.querySelector('[data-id="{node_id}"]').getBoundingClientRect();
        const dock=document.querySelector(
          '[data-testid=node-configuration-dock]'
        ).getBoundingClientRect();
        return {{
          topGap:dock.top-node.bottom,
          bottomGap:node.top-dock.bottom,
          centerGap:Math.abs(
            (dock.left+dock.width/2)-(node.left+node.width/2)
          ),
        }}
        """
    )
    assert (
        abs(geometry["topGap"] - 12) < 1.5
        or abs(geometry["bottomGap"] - 12) < 1.5
    ), geometry
    assert geometry["centerGap"] < 1.5, geometry
    return released["after"]


def select_box(automation, selected_node_ids):
    bounds = automation.eval(
        f"""
        const rects={json.dumps(selected_node_ids)}.map(id=>document.querySelector('[data-id="'+id+'"]').getBoundingClientRect());
        return {{
          left:Math.min(...rects.map(rect=>rect.left))-18,
          top:Math.min(...rects.map(rect=>rect.top))-18,
          right:Math.max(...rects.map(rect=>rect.right))+18,
          bottom:Math.max(...rects.map(rect=>rect.bottom))+18,
        }}
        """
    )
    automation.eval(
        f"""
        const pane=document.querySelector('.react-flow__pane');
        pane.setPointerCapture=()=>{{}};
        pane.releasePointerCapture=()=>{{}};
        const base={{bubbles:true,cancelable:true,view:window,button:0,pointerId:1,pointerType:'mouse',isPrimary:true}};
        pane.dispatchEvent(new PointerEvent('pointerdown',{{...base,buttons:1,clientX:{bounds["left"]},clientY:{bounds["top"]}}}));
        pane.dispatchEvent(new PointerEvent('pointermove',{{...base,buttons:1,clientX:{bounds["left"] + (bounds["right"] - bounds["left"]) / 2},clientY:{bounds["top"] + (bounds["bottom"] - bounds["top"]) / 2}}}));
        await new Promise(resolve=>requestAnimationFrame(resolve));
        pane.dispatchEvent(new PointerEvent('pointermove',{{...base,buttons:1,clientX:{bounds["right"]},clientY:{bounds["bottom"]}}}));
        await new Promise(resolve=>requestAnimationFrame(resolve));
        pane.dispatchEvent(new PointerEvent('pointerup',{{...base,buttons:0,clientX:{bounds["right"]},clientY:{bounds["bottom"]}}}));
        pane.dispatchEvent(new MouseEvent('click',{{...base,view:window,clientX:{bounds["right"]},clientY:{bounds["bottom"]}}}));
        return true
        """
    )


def flow(automation, window, _pid, screenshot):
    project = support.create_project(automation, "Ticket 02")

    support.wait_for(
        automation,
        "const toolbar=document.querySelector('[data-testid=canvas-toolbar]');"
        "return toolbar && Math.abs(toolbar.getBoundingClientRect().top+toolbar.getBoundingClientRect().height/2-innerHeight/2)<2;",
        "centered left toolbar",
    )
    click(automation, "[data-testid=toolbar-library]")
    support.wait_for(
        automation,
        "return !!document.querySelector('[data-testid=library-modal]') && "
        "document.querySelector('[data-testid=library-tab-project]')?.hasAttribute('data-active')",
        "library modal",
    )
    automation.eval(
        "document.querySelector('[data-testid=library-modal]')?.dispatchEvent("
        "new KeyboardEvent('keydown',{key:'Escape',bubbles:true,cancelable:true}));return true"
    )
    support.wait_for(
        automation,
        "return !document.querySelector('[data-testid=library-modal]')",
        "library modal close",
    )
    for kind in ("text", "image", "video", "audio"):
        add_node(automation, kind)
    support.wait_for(
        automation,
        "return document.querySelectorAll('.react-flow__node').length===4",
        "four created nodes",
    )

    for index, kind in enumerate(("text", "image", "video", "audio")):
        automation.eval(
            "const pane=document.querySelector('.react-flow__pane');"
            "pane.dispatchEvent(new MouseEvent('contextmenu',{bubbles:true,cancelable:true,clientX:520,clientY:330}));"
            "return true"
        )
        support.wait_for(
            automation,
            f"return !!document.querySelector('[data-testid=context-add-{kind}]')",
            "pane context menu",
        )
        click(automation, f"[data-testid=context-add-{kind}]")
        support.wait_for(
            automation,
            f"return document.querySelectorAll('.react-flow__node').length==={5+index}",
            "context-created node",
        )
    for count in (7, 6, 5, 4):
        canvas_key(automation, "z", control=True)
        support.wait_for(
            automation,
            f"return document.querySelectorAll('.react-flow__node').length==={count}",
            "context creation undo",
        )
    automation.eval(
        "const pane=document.querySelector('.react-flow__pane');"
        "pane.dispatchEvent(new MouseEvent('contextmenu',{bubbles:true,cancelable:true,clientX:620,clientY:360}));"
        "return true"
    )
    support.wait_for(
        automation,
        "return !!document.querySelector('[data-testid=context-add-text]')",
        "second text menu",
    )
    click(automation, "[data-testid=context-add-text]")
    support.wait_for(
        automation,
        "return document.querySelectorAll('.react-flow__node').length===5",
        "second text node",
    )

    identifiers = node_ids(automation)
    first_text, image_node, video_node, audio_node, second_text = identifiers
    automation.eval("await window.kurobakoFlushPending();return true")
    positioned = automation.eval(
        f"return await window.mygo.call('Projects.GetCanvas',{json.dumps(project)})"
    )
    second_layout = next(
        entry for entry in positioned["nodes"] if entry["node"]["id"] == second_text
    )
    assert second_layout["x"] == 620 and second_layout["y"] == 360, second_layout
    open_node_editor(automation, first_text)
    assert automation.eval(
        "return document.getElementById('root').inert===true"
    )
    automation.eval(
        """
        const focusable=[...document.querySelector('.text-editor-window').querySelectorAll(
          "button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex='-1']), [contenteditable='true']"
        )].filter(element=>element.getClientRects().length>0);
        window.__textEditorFirst=focusable[0];
        window.__textEditorLast=focusable[focusable.length-1];
        window.__textEditorLast.focus();
        window.__textEditorLast.dispatchEvent(new KeyboardEvent('keydown',{
          key:'Tab',code:'Tab',bubbles:true,cancelable:true,
        }));
        return true
        """
    )
    support.wait_for(
        automation,
        "return document.activeElement===window.__textEditorFirst",
        "text editor tab cycle",
    )
    automation.eval(
        """
        window.__textEditorFirst.focus();
        window.__textEditorFirst.dispatchEvent(new KeyboardEvent('keydown',{
          key:'Tab',code:'Tab',shiftKey:true,bubbles:true,cancelable:true,
        }));
        return true
        """
    )
    support.wait_for(
        automation,
        "return document.activeElement===window.__textEditorLast",
        "text editor reverse tab cycle",
    )
    before_initialization_write = get_node(automation, first_text)
    time.sleep(0.35)
    automation.eval("await window.kurobakoFlushPending();return true")
    after_initialization_write = get_node(automation, first_text)
    assert (
        after_initialization_write["current_asset_id"]
        == before_initialization_write["current_asset_id"]
    ), after_initialization_write
    assert (
        after_initialization_write["text_body"]
        == before_initialization_write["text_body"]
    ), after_initialization_write
    format_labels = automation.eval(
        "return [...document.querySelectorAll('.text-editor-format-button')]"
        ".map(button=>button.getAttribute('aria-label'))"
    )
    assert format_labels == [
        "加粗",
        "斜体",
        "标题",
        "引用",
        "项目列表",
        "有序列表",
    ], format_labels
    type_in_editor(automation, "剧本初稿")
    editor_key(automation, "z", control=True)
    support.wait_for(
        automation,
        "const editor=document.querySelector('.text-editor-window .tiptap');"
        "return editor && !editor.innerText.includes('剧本初稿')",
        "editor-local undo",
    )
    assert automation.eval(
        "return document.querySelectorAll('.react-flow__node').length===5"
    )
    # 组合结束与桌面退出发生在同一轮事件中，保存要读取已确认的正文
    saved = automation.eval(
        f"""
        const editor = document.querySelector('.text-editor-window .tiptap');
        editor.focus();
        editor.dispatchEvent(new CompositionEvent('compositionstart', {{bubbles: true}}));
        document.execCommand('insertText', false, '剧本初稿');
        editor.dispatchEvent(new CompositionEvent('compositionend', {{bubbles: true, data: '剧本初稿'}}));
        await window.kurobakoFlushPending();
        return (await window.mygo.call('Nodes.GetNode', {json.dumps(first_text)})).text_body;
        """
    )
    assert saved == "剧本初稿", saved
    support.wait_for(
        automation,
        f"return (await window.mygo.call('Nodes.GetNode',{json.dumps(first_text)})).text_body.includes('剧本初稿')",
        "text save",
    )
    close_editor(automation)
    assert automation.eval(
        "return document.getElementById('root').inert===false"
    )
    support.wait_for(
        automation,
        f"return document.querySelector('[data-id=\"{first_text}\"]').textContent.includes('剧本初稿')",
        "text preview",
    )
    support.wait_for(
        automation,
        f"return (await window.mygo.call('Nodes.GetNode',{json.dumps(first_text)})).text_body==='剧本初稿'",
        "flushed editor body",
    )

    first_record = get_node(automation, first_text)
    original_asset_id = first_record["current_asset_id"]
    assert original_asset_id, first_record
    open_node_editor(automation, first_text)
    replace_editor_text(automation, "剧本初稿修订")
    automation.eval("await window.kurobakoFlushPending();return true")
    close_editor(automation)
    support.wait_for(
        automation,
        f"return document.querySelector('[data-id=\"{first_text}\"]').textContent.includes('剧本初稿修订')",
        "single-owner text preview",
    )
    single_owner = get_node(automation, first_text)
    assert single_owner["current_asset_id"] == original_asset_id, single_owner
    assert single_owner["text_body"] == "剧本初稿修订", single_owner

    rich_markdown = (
        "# 通知刷新\n\n"
        "***粗斜体*** 与 **加粗中的*斜体***\n\n"
        "> 引用第一段\n"
        ">\n"
        "> - 引用第一项\n"
        "> - 引用第二项\n"
        ">\n"
        "> 引用第二段"
    )
    automation.eval(
        f"await window.mygo.call('Nodes.UpdateTextNodeBody',{json.dumps(first_text)},{json.dumps(rich_markdown)});return true"
    )
    support.wait_for(
        automation,
        f"return document.querySelector('[data-id=\"{first_text}\"]').textContent.includes('通知刷新')",
        "resourceChanged text refresh",
    )
    support.wait_for(
        automation,
        f"return !!document.querySelector('[data-id=\"{first_text}\"] .markdown-preview h1') && "
        f"!!document.querySelector('[data-id=\"{first_text}\"] .markdown-preview strong')",
        "markdown preview structure",
    )
    support.wait_for(
        automation,
        f"return !!document.querySelector('[data-id=\"{first_text}\"] .markdown-preview em strong, "
        f"[data-id=\"{first_text}\"] .markdown-preview strong em') && "
        f"document.querySelectorAll('[data-id=\"{first_text}\"] .markdown-preview blockquote ul li').length===2 && "
        f"document.querySelectorAll('[data-id=\"{first_text}\"] .markdown-preview blockquote > p').length===2",
        "nested markdown preview structure",
    )
    open_node_editor(automation, first_text)
    support.wait_for(
        automation,
        "return !!document.querySelector('.text-editor-window .tiptap h1') && "
        "!!document.querySelector('.text-editor-window .tiptap strong')",
        "markdown editor structure",
    )
    replace_editor_text(automation, "剧本终稿")
    close_editor(automation)
    support.wait_for(
        automation,
        f"return document.querySelector('[data-id=\"{first_text}\"]').textContent.includes('剧本终稿')",
        "final text preview",
    )

    second_record = get_node(automation, second_text)
    assert second_record["type_locked"] is False, second_record
    open_config(automation, second_text)
    select_option(automation, "[aria-label=节点类型]", "图片")
    support.wait_for(
        automation,
        f"return (await window.mygo.call('Nodes.GetNode',{json.dumps(second_text)})).type==='image'",
        "node type switch to image",
    )
    select_option(automation, "[aria-label=节点类型]", "文本")
    support.wait_for(
        automation,
        f"return (await window.mygo.call('Nodes.GetNode',{json.dumps(second_text)})).type==='text'",
        "node type switch back to text",
    )
    assert get_node(automation, second_text)["type_locked"] is False
    automation.eval(
        "document.querySelector('[data-testid=node-configuration-dock]').dispatchEvent("
        "new KeyboardEvent('keydown',{key:'Escape',bubbles:true,cancelable:true}));return true"
    )
    support.wait_for(
        automation,
        "return !document.querySelector('[data-testid=node-configuration-dock]')",
        "node type configuration close",
    )

    open_node_editor(automation, first_text)
    editor_clear_and_insert_nested_markdown(automation)
    automation.eval("await window.kurobakoFlushPending();return true")
    close_editor(automation)
    support.wait_for(
        automation,
        f"return !!document.querySelector('[data-id=\"{first_text}\"] .markdown-preview ul li') && "
        f"!!document.querySelector('[data-id=\"{first_text}\"] .markdown-preview ul ul li') && "
        f"!!document.querySelector('[data-id=\"{first_text}\"] .markdown-preview ol li')",
        "nested markdown preview structure",
    )
    preview_markers = automation.eval(
        f"return [...document.querySelectorAll('[data-id=\"{first_text}\"] .markdown-preview ul li, [data-id=\"{first_text}\"] .markdown-preview ol li')]"
        ".map(element=>getComputedStyle(element).listStyleType)"
    )
    assert preview_markers and all(value != "none" for value in preview_markers), (
        preview_markers
    )
    assert automation.eval(
        f"return document.querySelector('[data-id=\"{first_text}\"] .markdown-preview ol').start===5"
    )
    open_node_editor(automation, first_text)
    support.wait_for(
        automation,
        "return !!document.querySelector('.text-editor-window .tiptap ul li') && "
        "!!document.querySelector('.text-editor-window .tiptap ul ul li') && "
        "!!document.querySelector('.text-editor-window .tiptap ol li')",
        "nested markdown editor structure",
    )
    editor_markers = automation.eval(
        "return [...document.querySelectorAll('.text-editor-window .tiptap ul li, .text-editor-window .tiptap ol li')]"
        ".map(element=>getComputedStyle(element).listStyleType)"
    )
    assert editor_markers and all(value != "none" for value in editor_markers), (
        editor_markers
    )
    close_editor(automation)
    open_node_editor(automation, first_text)
    editor_insert_loose_list(automation)
    automation.eval("await window.kurobakoFlushPending();return true")
    close_editor(automation)
    support.wait_for(
        automation,
        f"return document.querySelectorAll('[data-id=\"{first_text}\"] .markdown-preview > ol').length===1 && "
        f"document.querySelectorAll('[data-id=\"{first_text}\"] .markdown-preview > ol > li').length===2 && "
        f"!!document.querySelector('[data-id=\"{first_text}\"] .markdown-preview > ol > li ul li')",
        "loose list markdown preview",
    )
    open_node_editor(automation, first_text)
    editor_clear_and_insert_nested_markdown(automation)
    automation.eval("await window.kurobakoFlushPending();return true")
    close_editor(automation)
    support.wait_for(
        automation,
        f"return !!document.querySelector('[data-id=\"{first_text}\"] .markdown-preview ul li') && "
        f"document.querySelector('[data-id=\"{first_text}\"] .markdown-preview ol').start===5",
        "restored nested markdown preview",
    )

    first_rect = automation.eval(
        f"const rect=document.querySelector('[data-id=\"{first_text}\"]').getBoundingClientRect();"
        "return {left:rect.left,top:rect.top}"
    )
    second_rect = automation.eval(
        f"const rect=document.querySelector('[data-id=\"{second_text}\"]').getBoundingClientRect();"
        "return {left:rect.left,top:rect.top}"
    )

    def capture_first_top():
        assert z_index(automation, first_text) > z_index(automation, second_text)

    drag_node(
        automation,
        first_text,
        second_rect["left"] - first_rect["left"],
        second_rect["top"] - first_rect["top"],
        capture_first_top,
    )
    automation.eval("await window.kurobakoFlushPending();return true")
    after_first = automation.eval(
        f"return await window.mygo.call('Projects.GetCanvas',{json.dumps(project)})"
    )
    first_after = next(
        entry for entry in after_first["nodes"] if entry["node"]["id"] == first_text
    )
    second_after = next(
        entry for entry in after_first["nodes"] if entry["node"]["id"] == second_text
    )
    assert first_after["z_index"] > second_after["z_index"], (
        first_after,
        second_after,
    )

    second_rect = automation.eval(
        f"const rect=document.querySelector('[data-id=\"{second_text}\"]').getBoundingClientRect();"
        "return {left:rect.left,top:rect.top}"
    )
    first_rect = automation.eval(
        f"const rect=document.querySelector('[data-id=\"{first_text}\"]').getBoundingClientRect();"
        "return {left:rect.left,top:rect.top}"
    )

    def capture_second_top():
        assert z_index(automation, second_text) > z_index(automation, first_text)

    drag_node(
        automation,
        second_text,
        first_rect["left"] - second_rect["left"],
        first_rect["top"] - second_rect["top"],
        capture_second_top,
    )
    automation.eval("await window.kurobakoFlushPending();return true")
    before_drag_undo = automation.eval(
        f"return await window.mygo.call('Projects.GetCanvas',{json.dumps(project)})"
    )
    second_rect = automation.eval(
        f"const rect=document.querySelector('[data-id=\"{second_text}\"]').getBoundingClientRect();"
        "return {left:rect.left,top:rect.top}"
    )
    capture_layout_events(automation)
    drag_node(automation, second_text, 80, 45)
    automation.eval("await window.kurobakoFlushPending();return true")
    assert_layout_event(automation, project, second_text)
    shifted = automation.eval(
        f"return await window.mygo.call('Projects.GetCanvas',{json.dumps(project)})"
    )
    shifted_second = next(
        entry for entry in shifted["nodes"] if entry["node"]["id"] == second_text
    )
    before_second = next(
        entry
        for entry in before_drag_undo["nodes"]
        if entry["node"]["id"] == second_text
    )
    assert abs(shifted_second["x"] - before_second["x"]) > 20, (
        shifted_second,
        before_second,
    )
    capture_layout_events(automation)
    canvas_key(automation, "z", control=True)
    automation.eval("await window.kurobakoFlushPending();return true")
    assert_layout_event(automation, project, second_text)
    restored = automation.eval(
        f"return await window.mygo.call('Projects.GetCanvas',{json.dumps(project)})"
    )
    assert restored == before_drag_undo, (restored, before_drag_undo)
    click(automation, "[data-testid=toolbar-library]")
    support.wait_for(
        automation,
        "return !!document.querySelector('[data-testid=library-tab-project]')",
        "library open for external layout update",
    )
    for next_x in (before_second["x"] + 12, before_second["x"]):
        capture_layout_events(automation)
        automation.eval(
            f"await window.mygo.call('Projects.UpdateNodePositions',{json.dumps(project)},"
            f"[{{id:{json.dumps(second_text)},x:{next_x},y:{before_second['y']},"
            f"z_index:{before_second['z_index']}}}]);return true"
        )
        assert_layout_event(automation, project, second_text)
        support.wait_for(
            automation,
            f"""
            const node=document.querySelector('[data-id="{second_text}"]');
            const transform=new DOMMatrixReadOnly(getComputedStyle(node).transform);
            return Math.abs(transform.m41-{next_x})<0.01;
            """,
            "external layout applied while library is open",
        )
    automation.eval(
        "document.querySelector('[data-testid=library-modal]').dispatchEvent("
        "new KeyboardEvent('keydown',{key:'Escape',bubbles:true,cancelable:true}));return true"
    )
    support.wait_for(
        automation,
        "return !document.querySelector('[data-testid=library-modal]')",
        "library closed",
    )
    automation.eval(
        """
        window.__kurobakoOriginalMygoCall=window.mygo.call;
        const originalCall=window.mygo.call;
        let positionsDelayed=false;
        window.mygo.call=async function(method,...args){
          if(method==='Projects.UpdateNodePositions'&&!positionsDelayed){
            positionsDelayed=true;
            await new Promise(resolve=>setTimeout(resolve,450));
          }
          return originalCall.call(window.mygo,method,...args);
        };
        return true
        """
    )
    drag_node(automation, second_text, 70, 30)
    drag_node(automation, second_text, -25, 15)
    automation.eval(
        "window.mygo.call=window.__kurobakoOriginalMygoCall;"
        "delete window.__kurobakoOriginalMygoCall;"
        "return true"
    )
    automation.eval("await window.kurobakoFlushPending();return true")
    consecutive = automation.eval(
        f"return await window.mygo.call('Projects.GetCanvas',{json.dumps(project)})"
    )
    assert consecutive != before_drag_undo, (consecutive, before_drag_undo)
    canvas_key(automation, "z", control=True)
    automation.eval("await window.kurobakoFlushPending();return true")
    first_consecutive_undo = automation.eval(
        f"return await window.mygo.call('Projects.GetCanvas',{json.dumps(project)})"
    )
    assert first_consecutive_undo not in (before_drag_undo, consecutive), (
        first_consecutive_undo,
        before_drag_undo,
        consecutive,
    )
    canvas_key(automation, "z", control=True)
    automation.eval("await window.kurobakoFlushPending();return true")
    second_consecutive_undo = automation.eval(
        f"return await window.mygo.call('Projects.GetCanvas',{json.dumps(project)})"
    )
    assert second_consecutive_undo == before_drag_undo, (
        second_consecutive_undo,
        before_drag_undo,
    )
    drag_node(automation, second_text, -260, 120)
    automation.eval("await window.kurobakoFlushPending();return true")
    before_multi = automation.eval(
        f"return await window.mygo.call('Projects.GetCanvas',{json.dumps(project)})"
    )
    before_multi_by_id = {
        entry["node"]["id"]: entry for entry in before_multi["nodes"]
    }

    select_box(automation, [first_text, second_text])
    support.wait_for(
        automation,
        "return document.querySelectorAll('.react-flow__node.selected').length===2",
        "multi selection",
    )
    automation.eval(
        f"""
        const node=document.querySelector('[data-id="{first_text}"]');
        const bounds=node.getBoundingClientRect();
        const pointerX=bounds.left+24,pointerY=bounds.top+24;
        const base={{bubbles:true,cancelable:true,view:window,button:0}};
        node.dispatchEvent(new MouseEvent('mousedown',{{...base,buttons:1,clientX:pointerX,clientY:pointerY}}));
        window.dispatchEvent(new MouseEvent('mousemove',{{...base,buttons:1,clientX:pointerX+40,clientY:pointerY+30}}));
        window.dispatchEvent(new MouseEvent('mousemove',{{...base,buttons:1,clientX:pointerX+100,clientY:pointerY+80}}));
        window.dispatchEvent(new MouseEvent('mouseup',{{...base,buttons:0,clientX:pointerX+100,clientY:pointerY+80}}));
        return true
        """
    )
    automation.eval("await window.kurobakoFlushPending();return true")
    moved = automation.eval(
        f"return await window.mygo.call('Projects.GetCanvas',{json.dumps(project)})"
    )
    moved_by_id = {entry["node"]["id"]: entry for entry in moved["nodes"]}
    for node_id in (first_text, second_text):
        original = before_multi_by_id[node_id]
        assert abs(moved_by_id[node_id]["x"] - original["x"]) > 20, (
            node_id,
            original,
            moved_by_id[node_id],
        )

    automation.eval(
        """
        const canvas=document.querySelector('.ticket-canvas');
        canvas.focus();
        canvas.dispatchEvent(new KeyboardEvent('keydown',{
          key:'F10',code:'F10',shiftKey:true,bubbles:true,cancelable:true,
        }));
        return true
        """
    )
    support.wait_for(
        automation,
        "return !!document.querySelector('[data-testid=selection-context-delete]')",
        "selection context menu",
    )
    assert automation.eval(
        "return document.querySelector('[data-testid=selection-context-delete]')"
        ".textContent.includes('2 个节点')"
    )
    click(automation, "[data-testid=selection-context-delete]")
    support.wait_for(
        automation,
        "return document.querySelectorAll('.react-flow__node').length===3",
        "context batch delete",
    )
    canvas_key(automation, "z", control=True)
    support.wait_for(
        automation,
        "return document.querySelectorAll('.react-flow__node').length===5",
        "context delete undo",
    )
    automation.eval(
        "await window.kurobakoFlushPending();"
        "await new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)));"
        "return true"
    )

    image_rect = automation.eval(
        f"const rect=document.querySelector('[data-id=\"{image_node}\"]').getBoundingClientRect();"
        "return {left:rect.left,top:rect.top}"
    )
    drag_node(automation, image_node, 900 - image_rect["left"], 500 - image_rect["top"])
    automation.eval("await window.kurobakoFlushPending();return true")
    support.wait_for(
        automation,
        f"return document.querySelector('[data-id=\"{image_node}\"]')"
        ".getBoundingClientRect().left>800",
        "image node clear of overlap",
    )
    automation.eval(
        """
        const pane=document.querySelector('.react-flow__pane');
        const bounds=pane.getBoundingClientRect();
        pane.setPointerCapture=()=>{};
        pane.releasePointerCapture=()=>{};
        const base={bubbles:true,cancelable:true,view:window,button:0,
          pointerId:1,pointerType:'mouse',isPrimary:true};
        const clientX=bounds.left+12,clientY=bounds.top+12;
        pane.dispatchEvent(new PointerEvent('pointerdown',{...base,buttons:1,clientX,clientY}));
        pane.dispatchEvent(new PointerEvent('pointerup',{...base,buttons:0,clientX,clientY}));
        pane.dispatchEvent(new MouseEvent('click',{...base,clientX,clientY}));
        return true
        """
    )
    support.wait_for(
        automation,
        "return document.querySelectorAll('.react-flow__node.selected').length===0",
        "canvas selection clear",
    )
    real_click(automation, f'[data-id="{image_node}"] .node-main-card')
    support.wait_for(
        automation,
        "return !!document.querySelector('[data-testid=node-configuration-dock]')",
        "single-click configuration",
    )
    automation.eval(
        "document.querySelector('[data-testid=node-configuration-dock]')?.dispatchEvent("
        "new KeyboardEvent('keydown',{key:'Escape',bubbles:true,cancelable:true}));return true"
    )
    support.wait_for(
        automation,
        "return !document.querySelector('[data-testid=node-configuration-dock]')",
        "configuration close",
    )
    automation.eval(
        "const pane=document.querySelector('.react-flow__pane');"
        "pane.dispatchEvent(new MouseEvent('contextmenu',{bubbles:true,cancelable:true,clientX:900,clientY:650}));"
        "return true"
    )
    support.wait_for(
        automation,
        "return !!document.querySelector('[data-testid=context-fit-view]')",
        "fit view menu item",
    )
    automation.eval(
        "document.activeElement.dispatchEvent(new KeyboardEvent('keydown',"
        "{key:'Escape',bubbles:true,cancelable:true}));return true"
    )
    support.wait_for(
        automation,
        "return !document.querySelector('[data-testid=canvas-context-menu]')",
        "context menu dismiss",
    )
    click(automation, "[data-testid=zoom-fit]")
    time.sleep(0.4)
    for node_id, kind, requested_x, delta_y in (
        (first_text, "text", 80, 45),
        (image_node, "image", -70, 40),
        (video_node, "video", 65, -35),
        (audio_node, "audio", -60, -40),
    ):
        open_config_dock(automation, node_id)
        center = automation.eval(
            f"const bounds=document.querySelector("
            f"'[data-id=\"{node_id}\"]').getBoundingClientRect();"
            "return bounds.left+bounds.width/2"
        )
        dock_width = automation.eval(
            "return document.querySelector("
            "'[data-testid=node-configuration-dock]')"
            ".getBoundingClientRect().width"
        )
        # Keep the dock center unclamped: React Flow consumes part of the first
        # move as the drag threshold, so inset the safe center range.
        safe_min = 16 + dock_width / 2 + 32
        safe_max = automation.eval("return innerWidth") - safe_min
        target_center = min(
            max(center + requested_x, safe_min),
            safe_max,
        )
        if abs(target_center - center) < 5:
            target_center = (
                min(center + 120, safe_max)
                if center < (safe_min + safe_max) / 2
                else max(center - 120, safe_min)
            )
        delta_x = target_center - center
        automation.eval("await window.kurobakoFlushPending();return true")
        before_canvas = automation.eval(
            f"return await window.mygo.call("
            f"'Projects.GetCanvas',{json.dumps(project)})"
        )
        before_entry = next(
            entry
            for entry in before_canvas["nodes"]
            if entry["node"]["id"] == node_id
        )
        drag_node_multistep(automation, node_id, delta_x, delta_y)
        automation.eval("await window.kurobakoFlushPending();return true")
        support.wait_for(
            automation,
            f"""
            const canvas=await window.mygo.call(
              'Projects.GetCanvas',{json.dumps(project)}
            );
            const entry=canvas.nodes.find(value=>value.node.id===
              {json.dumps(node_id)}
            );
            const element=document.querySelector(
              '[data-id="{node_id}"]'
            );
            if(!entry||!element)return false;
            const matrix=new DOMMatrix(getComputedStyle(element).transform);
            return Math.abs(entry.x-matrix.e)<0.6 &&
              Math.abs(entry.y-matrix.f)<0.6;
            """,
            f"{kind} drag persistence",
        )
        after_canvas = automation.eval(
            f"return await window.mygo.call("
            f"'Projects.GetCanvas',{json.dumps(project)})"
        )
        after_entry = next(
            entry
            for entry in after_canvas["nodes"]
            if entry["node"]["id"] == node_id
        )
        assert abs(after_entry["x"] - before_entry["x"]) > 5, (
            kind,
            before_entry,
            after_entry,
        )
        assert abs(after_entry["y"] - before_entry["y"]) > 5, (
            kind,
            before_entry,
            after_entry,
        )
        assert after_entry["z_index"] > before_entry["z_index"], (
            kind,
            before_entry,
            after_entry,
        )
        close_config_dock(automation)
    automation.eval("await window.kurobakoFlushPending();return true")
    snapshot = automation.eval(
        f"return await window.mygo.call('Projects.GetCanvas',{json.dumps(project)})"
    )
    assert snapshot["nodes"], snapshot
    capture = automation.call("capture", {"window": window})
    Path(screenshot).parent.mkdir(parents=True, exist_ok=True)
    Path(screenshot).write_bytes(base64.b64decode(capture["png"]))
    automation.menu("文件", "退出 Kurobako")
    return project, "Ticket 02", snapshot


def restart(automation, project, _name, snapshot):
    support.wait_for(
        automation,
        f"return !!document.querySelector('[data-testid=project-card-{project}]')",
        "restart",
    )
    automation.eval(
        f"document.querySelector('[data-testid=open-project-{project}]').click();return true"
    )
    support.wait_for(
        automation,
        "return document.querySelectorAll('.react-flow__node').length===5",
        "restored nodes",
    )
    automation.eval("await window.kurobakoFlushPending();return true")
    actual = automation.eval(
        f"return await window.mygo.call('Projects.GetCanvas',{json.dumps(project)})"
    )
    assert actual == snapshot, (actual, snapshot)
    nodes = {entry["node"]["id"]: entry for entry in actual["nodes"]}
    for entry in actual["nodes"]:
        node_id = entry["node"]["id"]
        assert z_index(automation, node_id) == nodes[node_id]["z_index"], (
            node_id,
            nodes[node_id]["z_index"],
            z_index(automation, node_id),
        )
    automation.menu("文件", "退出 Kurobako")


if __name__ == "__main__":
    raise SystemExit(support.main("ticket02", flow, restart))
