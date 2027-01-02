"""桌面 E2E 共享 DOM / IPC / ReactFlow / Tiptap / 生成面板 / 菜单 / 对话框桩原语"""

from __future__ import annotations

import base64
import json
import mimetypes
from pathlib import Path
import sys
import time
from typing import Any, Callable

from .harness import Automation, wait_for, wait_until


IS_MACOS = sys.platform == "darwin"
MYGO_BRIDGE_JS = "(window.webkit?.messageHandlers?.mygo||window.chrome?.webview)"


# --- IPC 与原生对话框桩 ---

def mygo_call(automation: Automation, method: str, *args: Any, deadline: float | None = None) -> Any:
    encoded = ", ".join(json.dumps(arg) for arg in args)
    return automation.eval(f"return await window.mygo.call({json.dumps(method)}{', ' + encoded if encoded else ''});", deadline=deadline)


def flush_pending(automation: Automation, deadline: float | None = None) -> None:
    automation.eval("await window.kurobakoFlushPending(); return true;", deadline=deadline)


def install_native_responses(automation: Automation, responses: dict[str, Any]) -> None:
    """在页面层拦截指定原生文件对话框 IPC（如 MediaFiles.Choose*）并返回测试路径"""
    automation.eval(
        f"(()=>{{const h={MYGO_BRIDGE_JS};if(!h)throw new Error('missing mygo webview bridge');"
        f"if(!window.__kurobakoE2ENative){{const orig=h.postMessage.bind(h);"
        f"window.__kurobakoE2ENative={{original:orig,responses:{{}}}};"
        f"h.postMessage=(msg)=>{{const p=JSON.parse(msg.slice(msg.indexOf('{{')));"
        f"if(Object.prototype.hasOwnProperty.call(window.__kurobakoE2ENative.responses,p.m)){{"
        f"window.__mygo.receive([{{t:'reply',k:p.k,id:p.id,ok:true,v:window.__kurobakoE2ENative.responses[p.m]}}]);return;}}"
        f"return orig(msg);}};}}"
        f"Object.assign(window.__kurobakoE2ENative.responses,{json.dumps(responses)});return true;}})()"
    )


def install_mygo_interceptor(automation: Automation, key: str, hold_method: str | None = None) -> None:
    held = json.dumps(hold_method) if hold_method else "null"
    automation.eval(
        f"(()=>{{const h={MYGO_BRIDGE_JS};if(!h)throw new Error('missing mygo webview bridge');const orig=h.postMessage.bind(h);"
        f"const st={{handler:h,original:orig,holdMethod:{held},calls:[],held:[],heldCalls:[]}};"
        f"window[{json.dumps(key)}]=st;h.postMessage=(msg)=>{{try{{"
        f"const p=JSON.parse(msg.slice(msg.indexOf('{{')));"
        f"if(p?.t==='call'&&p.m){{st.calls.push(p.m);if(st.holdMethod===p.m){{st.held.push(msg);st.heldCalls.push({{method:p.m,args:p.a??[]}});return;}}}}"
        f"}}catch{{}}return orig(msg);}};return true;}})()"
    )


def release_mygo_interceptor(automation: Automation, key: str) -> dict[str, Any]:
    return automation.eval(
        f"(()=>{{const st=window[{json.dumps(key)}];if(!st)return {{calls:[],heldCalls:[],released:0}};"
        f"st.handler.postMessage=st.original;const calls=st.calls.slice(),held=st.held.slice(),heldCalls=st.heldCalls.slice();"
        f"st.held=[];st.heldCalls=[];delete window[{json.dumps(key)}];"
        f"for(const msg of held)st.original.call(st.handler,msg);return {{calls,heldCalls,released:held.length}};}})()"
    )


# --- DOM 查询、等待与表单输入 ---

def exists(automation: Automation, selector: str) -> bool:
    return bool(automation.eval(f"return !!document.querySelector({json.dumps(selector)});"))


def count(automation: Automation, selector: str) -> int:
    return int(automation.eval(f"return document.querySelectorAll({json.dumps(selector)}).length;"))


def text_of(automation: Automation, selector: str) -> str:
    return str(automation.eval(f"return document.querySelector({json.dumps(selector)})?.textContent?.trim()??'';"))


def rect_of(automation: Automation, selector: str) -> dict[str, float]:
    return automation.eval(
        f"const el=document.querySelector({json.dumps(selector)});if(!el)throw new Error('missing '+{json.dumps(selector)});"
        "const r=el.getBoundingClientRect();return {left:r.left,top:r.top,right:r.right,bottom:r.bottom,width:r.width,height:r.height};"
    )


def wait_selector(automation: Automation, selector: str, label: str | None = None, *, absent: bool = False, visible: bool = False, timeout: float = 10.0) -> None:
    sel = json.dumps(selector)
    if absent:
        script = f"return !document.querySelector({sel});"
    elif visible:
        script = (
            f"const el=document.querySelector({sel});if(!el)return false;"
            "const r=el.getBoundingClientRect(),s=getComputedStyle(el);"
            "return r.width>0&&r.height>0&&s.visibility!=='hidden'&&s.display!=='none';"
        )
    else:
        script = f"return !!document.querySelector({sel});"
    wait_for(automation, script, label or selector, timeout=timeout)


def set_input(automation: Automation, test_id: str, value: str, *, follow_up: str = "", selector: str | None = None) -> None:
    target = selector or f'[data-testid="{test_id}"]'
    automation.eval(
        f"const el=document.querySelector({json.dumps(target)});if(!el)throw new Error('missing input '+{json.dumps(target)});"
        "const proto=el instanceof HTMLTextAreaElement?HTMLTextAreaElement.prototype:HTMLInputElement.prototype;"
        f"Object.getOwnPropertyDescriptor(proto,'value').set.call(el,{json.dumps(value)});"
        f"el.dispatchEvent(new Event('input',{{bubbles:true}}));{follow_up}return true;"
    )


def set_select(automation: Automation, test_id: str, value: str) -> None:
    is_native = automation.eval(
        f"const el=document.querySelector('[data-testid=\"{test_id}\"]');if(!el)throw new Error('missing select {test_id}');"
        "return el instanceof HTMLSelectElement;"
    )
    if is_native:
        automation.eval(
            f"const el=document.querySelector('[data-testid=\"{test_id}\"]');"
            f"Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype,'value').set.call(el,{json.dumps(value)});"
            "el.dispatchEvent(new Event('change',{bubbles:true}));return true;"
        )
        return
    click(automation, f'[data-testid="{test_id}"]')
    option_selector = f'[data-testid="{test_id}-option-{value}"]'
    wait_selector(automation, option_selector, f"{test_id} option {value}", visible=True)
    real_click(automation, option_selector)
    wait_for(
        automation,
        f"return !document.querySelector('[data-testid=\"{test_id}\"]')?.hasAttribute('data-popup-open');",
        f"{test_id} option {value} close",
    )


def select_option(automation: Automation, trigger: str, label: str) -> None:
    click(automation, trigger)
    matcher = f"const exp={json.dumps(label)},match=v=>{{const t=v.textContent.trim();return t===exp||t.startsWith(exp+'·')||t.startsWith(exp+' ·');}};"
    wait_for(automation, f"{matcher}return [...document.querySelectorAll('[role=option]')].some(match);", f"option {label}")
    automation.eval(f"{matcher}const opt=[...document.querySelectorAll('[role=option]')].find(match);if(!opt)throw new Error('missing option '+exp);opt.dispatchEvent(new PointerEvent('pointerdown',{{bubbles:true,cancelable:true,pointerType:'mouse',button:0,buttons:1}}));opt.click();return true;")


def wait_for_saved(automation: Automation, timeout: float = 10.0) -> None:
    wait_for(automation, "return document.querySelector('[data-testid=\"save-status\"]')?.dataset.state==='saved';", "saved state", timeout=timeout)


# --- 指针、键盘、右键菜单与文件拖放 ---

def click(automation: Automation, selector: str, *, detail: int = 1, control: bool = False, shift: bool = False) -> None:
    automation.eval(
        f"const el=document.querySelector({json.dumps(selector)});if(!el)throw new Error('missing '+{json.dumps(selector)});"
        f"const r=el.getBoundingClientRect();el.dispatchEvent(new MouseEvent('click',{{bubbles:true,cancelable:true,view:window,button:0,"
        f"clientX:r.left+r.width/2,clientY:r.top+r.height/2,detail:{detail},ctrlKey:{str(control).lower()},shiftKey:{str(shift).lower()}}}));return true;"
    )


def click_text(automation: Automation, selector: str, text: str) -> None:
    automation.eval(
        f"const el=[...document.querySelectorAll({json.dumps(selector)})].find(v=>v.textContent.trim()==={json.dumps(text)});"
        f"if(!el)throw new Error('missing text '+{json.dumps(text)});el.click();return true;"
    )


def real_click(
    automation: Automation, selector: str, *, x_fraction: float = 0.5, y_fraction: float = 0.5, detail: int = 1, guard: str | None = None
) -> None:
    """基于 elementFromPoint 命中测试派发完整 pointer/mouse 点击序列"""
    target_guard = guard or selector
    automation.eval(
        f"const el=document.querySelector({json.dumps(selector)});if(!el)throw new Error('missing '+{json.dumps(selector)});"
        f"const r=el.getBoundingClientRect(),x=r.left+r.width*{x_fraction},y=r.top+r.height*{y_fraction},hit=document.elementFromPoint(x,y);"
        f"if(!hit||!hit.closest({json.dumps(target_guard)}))throw new Error('click target obscured for '+{json.dumps(selector)});"
        f"const b={{bubbles:true,cancelable:true,view:window,button:0,clientX:x,clientY:y,detail:{detail}}},p={{...b,pointerId:1,pointerType:'mouse',isPrimary:true}};"
        "hit.dispatchEvent(new PointerEvent('pointerover',p));hit.dispatchEvent(new MouseEvent('mouseover',b));"
        "hit.dispatchEvent(new PointerEvent('pointermove',p));hit.dispatchEvent(new MouseEvent('mousemove',b));"
        "const down=new PointerEvent('pointerdown',{...p,buttons:1});hit.dispatchEvent(down);hit.dispatchEvent(new MouseEvent('mousedown',{...b,buttons:1}));"
        "if(!down.defaultPrevented)hit.closest('button,input,textarea,select,[tabindex],[role=slider]')?.focus?.();"
        "hit.dispatchEvent(new PointerEvent('pointerup',{...p,buttons:0}));hit.dispatchEvent(new MouseEvent('mouseup',{...b,buttons:0}));"
        "hit.dispatchEvent(new MouseEvent('click',b));return true;"
    )


def double_click(automation: Automation, selector: str, *, point: tuple[float, float] | None = None, guard: str | None = None, interval_ms: int = 60) -> None:
    x_js, y_js, target_guard = (json.dumps(point[0]) if point else "r.left+r.width/2"), (json.dumps(point[1]) if point else "r.top+r.height/2"), guard or selector
    automation.eval(
        f"const el=document.querySelector({json.dumps(selector)});if(!el)throw new Error('missing '+{json.dumps(selector)});"
        f"const r=el.getBoundingClientRect(),x={x_js},y={y_js},hit=document.elementFromPoint(x,y);"
        f"if(!hit||!hit.closest({json.dumps(target_guard)}))throw new Error('dblclick obscured for '+{json.dumps(selector)});"
        "const b={bubbles:true,cancelable:true,view:window,button:0,clientX:x,clientY:y};"
        "const send=d=>{const p={...b,detail:d,pointerId:1,pointerType:'mouse',isPrimary:true};"
        "hit.dispatchEvent(new PointerEvent('pointerdown',{...p,buttons:1}));hit.dispatchEvent(new MouseEvent('mousedown',{...b,detail:d,buttons:1}));"
        "hit.dispatchEvent(new PointerEvent('pointerup',p));hit.dispatchEvent(new MouseEvent('mouseup',{...b,detail:d}));hit.dispatchEvent(new MouseEvent('click',{...b,detail:d}));};"
        f"send(1);await new Promise(res=>setTimeout(res,{interval_ms}));send(2);hit.dispatchEvent(new MouseEvent('dblclick',{{...b,detail:2}}));return true;"
    )


def context_menu(automation: Automation, selector: str, *, x_offset: float = 24, y_offset: float = 24, client_point: tuple[float, float] | None = None) -> None:
    x_js = json.dumps(client_point[0]) if client_point else f"r.left+{x_offset}"
    y_js = json.dumps(client_point[1]) if client_point else f"r.top+{y_offset}"
    automation.eval(
        f"const el=document.querySelector({json.dumps(selector)});if(!el)throw new Error('missing '+{json.dumps(selector)});"
        f"const r=el.getBoundingClientRect();el.dispatchEvent(new MouseEvent('contextmenu',{{bubbles:true,cancelable:true,view:window,button:2,clientX:{x_js},clientY:{y_js}}}));return true;"
    )


def press_key(
    automation: Automation,
    selector: str | None,
    key: str,
    *,
    control: bool = False,
    shift: bool = False,
    meta: bool = False,
    primary_mod: bool = False,
    code: str = "",
    focus: bool = False,
) -> None:
    if primary_mod:
        if IS_MACOS:
            meta = True
        else:
            control = True
    target_js = f"document.querySelector({json.dumps(selector)})" if selector else "(document.activeElement||window)"
    automation.eval(
        f"const t={target_js};if(!t)throw new Error('missing key target '+{json.dumps(selector)});if({str(focus).lower()})t.focus?.();"
        f"t.dispatchEvent(new KeyboardEvent('keydown',{{key:{json.dumps(key)},code:{json.dumps(code)},ctrlKey:{str(control).lower()},shiftKey:{str(shift).lower()},metaKey:{str(meta).lower()},bubbles:true,cancelable:true}}));return true;"
    )


def press_escape(automation: Automation, selector: str | None = None) -> None:
    press_key(automation, selector, "Escape", code="Escape")


def drag_slider(
    automation: Automation, selector: str, start_fraction: float, end_fraction: float,
    *, vertical: bool = False, steps: int = 4, exit_outside: bool = False, mid_check: str | None = None,
) -> Any:
    # 弹出层展开动画期间滑块包围盒仍在偏移，先等目标及祖先链有限动画收敛后再读取坐标
    wait_settled(automation, selector, f"slider {selector} settled", include_ancestors=True, check_opacity=False, timeout=5.0)
    sx = "r.left+r.width/2" if vertical else f"r.left+r.width*{start_fraction}"
    sy = f"r.bottom-r.height*{start_fraction}" if vertical else "r.top+r.height/2"
    ex_a = "r.left+r.width/2" if vertical else f"r.left+r.width*{end_fraction}"
    ey_a = f"r.bottom-r.height*{end_fraction}" if vertical else "r.top+r.height/2"
    ex, ey = ("(exA+18)" if (vertical and exit_outside) else "exA"), ("eyA" if (vertical or not exit_outside) else "(eyA+18)")
    return automation.eval(
        f"const el=document.querySelector({json.dumps(selector)});if(!el)throw new Error('missing '+{json.dumps(selector)});"
        f"const r=el.getBoundingClientRect(),sx={sx},sy={sy},exA={ex_a},eyA={ey_a},ex={ex},ey={ey},hit=document.elementFromPoint(sx,sy);"
        f"if(!hit||!hit.closest({json.dumps(selector)}))throw new Error('slider obscured');"
        "const b={bubbles:true,cancelable:true,view:window,button:0,pointerId:1,pointerType:'mouse',isPrimary:true};"
        "hit.dispatchEvent(new PointerEvent('pointerdown',{...b,buttons:1,clientX:sx,clientY:sy}));hit.dispatchEvent(new MouseEvent('mousedown',{...b,buttons:1,clientX:sx,clientY:sy}));"
        f"for(let s=1;s<={steps};s++){{const mx=sx+(ex-sx)*s/{steps},my=sy+(ey-sy)*s/{steps},mt=document.elementFromPoint(mx,my)||window;"
        "mt.dispatchEvent(new PointerEvent('pointermove',{...b,buttons:1,clientX:mx,clientY:my}));mt.dispatchEvent(new MouseEvent('mousemove',{...b,buttons:1,clientX:mx,clientY:my}));"
        "await new Promise(res=>requestAnimationFrame(res));}"
        f"let mid=null;{f'mid=(()=>{{{mid_check}}})();' if mid_check else ''}"
        "const ut=document.elementFromPoint(ex,ey)||window;ut.dispatchEvent(new PointerEvent('pointerup',{...b,buttons:0,clientX:ex,clientY:ey}));"
        "ut.dispatchEvent(new MouseEvent('mouseup',{...b,buttons:0,clientX:ex,clientY:ey}));return mid;"
    )


def dispatch_file_event(automation: Automation, file_path: Path, target_selector: str, *, mime_type: str | None = None, paste: bool = False, filename: str | None = None) -> None:
    mime = mime_type or mimetypes.guess_type(file_path.name)[0] or "application/octet-stream"
    encoded, prop = base64.b64encode(file_path.read_bytes()).decode(), ("clipboardData" if paste else "dataTransfer")
    automation.eval(
        f"(()=>{{const bytes=Uint8Array.from(atob({json.dumps(encoded)}),c=>c.charCodeAt(0));"
        f"const file=new File([bytes],{json.dumps(filename or file_path.name)},{{type:{json.dumps(mime)}}});"
        f"const t=document.querySelector({json.dumps(target_selector)});if(!t)throw new Error('missing file target');"
        f"const r=t.getBoundingClientRect(),ev=new Event({json.dumps('paste' if paste else 'drop')},{{bubbles:true,cancelable:true}});"
        f"Object.defineProperties(ev,{{clientX:{{value:r.left+r.width/2}},clientY:{{value:r.top+r.height/2}},{prop}:{{value:{{types:['Files'],files:[file],dropEffect:'copy'}}}}}});"
        f"{'' if paste else 't.focus?.();'}t.dispatchEvent(ev);return true;}})()"
    )


# --- 项目首页与视口 ---

def create_project(automation: Automation, name: str) -> str:
    if exists(automation, "[data-testid=workspace]"):
        back_to_projects(automation)
    wait_selector(automation, "[data-testid=new-project-button]", "new project button")
    click(automation, "[data-testid=new-project-button]")
    wait_selector(automation, "[data-testid=create-project-input]", "create project dialog")
    set_input(automation, "create-project-input", name)
    click(automation, "[data-testid=create-project-submit]")
    wait_selector(automation, "[data-testid=workspace]", "workspace")
    return str(automation.eval("return document.querySelector('[data-testid=workspace]').dataset.projectId;"))


def open_project(automation: Automation, project_id: str) -> None:
    wait_selector(automation, f"[data-testid=project-card-{project_id}]", f"project card {project_id}")
    click(automation, f"[data-testid=open-project-{project_id}]")
    wait_for(automation, f"return document.querySelector('[data-testid=workspace]')?.dataset.projectId==={json.dumps(project_id)};", f"workspace {project_id}")


def back_to_projects(automation: Automation) -> None:
    flush_pending(automation)
    click(automation, "[data-testid=back-to-projects]")
    wait_selector(automation, "[data-testid=project-list]", "project list")


def read_viewport(automation: Automation, deadline: float | None = None) -> tuple[float, float, float]:
    v = automation.eval(
        "const w=document.querySelector('[data-testid=\"workspace\"]');"
        "return {x:Number(w.dataset.viewportX),y:Number(w.dataset.viewportY),zoom:Number(w.dataset.viewportZoom)};",
        deadline=deadline,
    )
    return (v["x"], v["y"], v["zoom"])


def assert_viewport(got: tuple[float, float, float], want: tuple[float, float, float], label: str, tolerance: float = 0.01) -> None:
    if len(got) != 3 or len(want) != 3 or any(abs(a - b) > tolerance for a, b in zip(got, want)):
        raise AssertionError(f"{label} = {got}, want {want}")


def wait_viewport_stable(automation: Automation, label: str, *, timeout: float = 10.0) -> tuple[float, float, float]:
    deadline, prev, since = time.monotonic() + timeout, read_viewport(automation), time.monotonic()
    while time.monotonic() < deadline:
        time.sleep(0.08)
        curr = read_viewport(automation)
        if all(abs(a - b) < 0.001 for a, b in zip(curr, prev)):
            if time.monotonic() - since >= 0.3:
                return curr
        else:
            since = time.monotonic()
        prev = curr
    raise AssertionError(f"{label} viewport did not stabilize")


def pan_canvas(automation: Automation, dx: int, dy: int) -> None:
    automation.eval(
        f"const p=document.querySelector('.react-flow__pane'),r=p.getBoundingClientRect(),x=r.left+r.width*0.52,y=r.top+r.height*0.5;"
        "const b={bubbles:true,cancelable:true,view:window,button:1,buttons:4};"
        "p.dispatchEvent(new MouseEvent('mousedown',{...b,clientX:x,clientY:y}));"
        f"window.dispatchEvent(new MouseEvent('mousemove',{{...b,clientX:x+{dx},clientY:y+{dy}}}));"
        f"window.dispatchEvent(new MouseEvent('mouseup',{{...b,clientX:x+{dx},clientY:y+{dy},buttons:0}}));return true;"
    )


def deselect_canvas(automation: Automation) -> None:
    automation.eval(
        "const p=document.querySelector('.react-flow__pane'),r=p.getBoundingClientRect(),b={bubbles:true,cancelable:true,view:window,button:0,clientX:r.left+12,clientY:r.top+12};"
        "p.dispatchEvent(new MouseEvent('mousedown',{...b,buttons:1}));p.dispatchEvent(new MouseEvent('mouseup',{...b,buttons:0}));p.dispatchEvent(new MouseEvent('click',b));return true;"
    )


# --- ReactFlow 节点、连线与拖拽 ---

def node_ids(automation: Automation) -> list[str]:
    return automation.eval("return [...document.querySelectorAll('.react-flow__node')].map(el=>el.dataset.id);")


def canvas_edges(automation: Automation) -> list[str]:
    return automation.eval("return [...document.querySelectorAll('.react-flow__edge')].map(el=>el.getAttribute('data-id'));")


def get_node(automation: Automation, node_id: str) -> dict[str, Any]:
    return mygo_call(automation, "Nodes.GetNode", node_id)


def get_config(automation: Automation, node_id: str) -> dict[str, Any]:
    return mygo_call(automation, "Nodes.GetNodeConfig", node_id)


def add_node(automation: Automation, kind: str) -> str:
    before = set(node_ids(automation))
    click(automation, "[data-testid=toolbar-add]")
    wait_selector(automation, f"[data-testid=add-{kind}]", f"create menu {kind}")
    click(automation, f"[data-testid=add-{kind}]")
    wait_for(automation, f"return document.querySelectorAll('.react-flow__node').length==={len(before) + 1};", f"{kind} node")
    nid = next(nid for nid in node_ids(automation) if nid not in before)
    # toolbar-add 挂载节点后才调用 focusNode 选中并启动 260ms setCenter 动画；先等选中再等视口稳定，避免后续 UpdateViewport 被 onMoveEnd 覆写
    wait_selector(automation, f'.react-flow__node[data-id="{nid}"].selected', f"{kind} node selected", timeout=5.0)
    wait_viewport_stable(automation, f"{kind} node focus", timeout=5.0)
    return nid


def add_node_at(automation: Automation, kind: str, client_x: float, client_y: float) -> str:
    before = set(node_ids(automation))
    context_menu(automation, ".react-flow__pane", client_point=(client_x, client_y))
    wait_selector(automation, f"[data-testid=context-add-{kind}]", f"context add {kind}")
    click(automation, f"[data-testid=context-add-{kind}]")
    wait_for(automation, f"return document.querySelectorAll('.react-flow__node').length==={len(before) + 1};", f"context {kind}")
    return next(nid for nid in node_ids(automation) if nid not in before)


def node_context(automation: Automation, node_id: str, item_test_id: str) -> None:
    context_menu(automation, f'[data-id="{node_id}"]')
    wait_selector(automation, f"[data-testid={item_test_id}]", f"node menu {item_test_id}")
    click(automation, f"[data-testid={item_test_id}]")


def open_node_action_bar(automation: Automation, node_id: str, *, rd: Any = None) -> None:
    """单选目标媒体节点并等待节点上方 Node Action Bar 显现（必要时先适应画布并关闭可能遮挡的生成面板）"""
    if exists(automation, "[data-testid=node-configuration-dock]"):
        close_config(automation)
    card_sel = f'[data-id="{node_id}"] .node-main-card'
    in_view = automation.eval(
        f"const c=document.querySelector({json.dumps(card_sel)});if(!c)return false;"
        "const r=c.getBoundingClientRect();"
        "return r.right>0&&r.left<innerWidth&&r.bottom>0&&r.top<innerHeight;"
    )
    if not in_view:
        click(automation, "[data-testid=zoom-fit]")
        wait_viewport_stable(automation, f"fit for node action bar {node_id}")
    bar_sel = f'[data-testid=node-action-bar][data-node-id="{node_id}"]'
    if not exists(automation, bar_sel):
        label_sel = f'[data-testid=node-name-label-floating-{node_id}]'
        if exists(automation, label_sel):
            if rd is not None:
                rd.click_selector(automation, label_sel)
            else:
                click(automation, label_sel)
        else:
            if rd is not None:
                rd.click_selector(automation, card_sel)
            else:
                click(automation, card_sel)
            if exists(automation, "[data-testid=node-configuration-dock]"):
                close_config(automation)
    wait_selector(automation, bar_sel, f"node action bar {node_id}", visible=True)


def open_node_action_edit_menu(automation: Automation, node_id: str, *, rd: Any = None) -> None:
    open_node_action_bar(automation, node_id, rd=rd)
    wait_selector(automation, "[data-testid=node-action-bar-edit]", "node action bar edit trigger", visible=True)
    if rd is not None:
        rd.click_selector(automation, "[data-testid=node-action-bar-edit]")
    else:
        click(automation, "[data-testid=node-action-bar-edit]")
    wait_selector(automation, "[data-testid=node-action-bar-edit-menu]", "node action bar edit menu", visible=True)


def click_node_action_edit(automation: Automation, node_id: str, action_key: str, *, rd: Any = None) -> None:
    open_node_action_edit_menu(automation, node_id, rd=rd)
    item_sel = f"[data-testid=node-action-bar-{action_key}]"
    wait_selector(automation, item_sel, f"node action bar {action_key}", visible=True)
    if rd is not None:
        rd.click_selector(automation, item_sel)
    else:
        click(automation, item_sel)


def open_node_action_extract_frame_menu(automation: Automation, node_id: str, *, rd: Any = None) -> None:
    open_node_action_bar(automation, node_id, rd=rd)
    wait_selector(automation, "[data-testid=node-action-bar-extract-frame]", "node action bar extract trigger", visible=True)
    if rd is not None:
        rd.click_selector(automation, "[data-testid=node-action-bar-extract-frame]")
    else:
        click(automation, "[data-testid=node-action-bar-extract-frame]")
    wait_selector(automation, "[data-testid=node-action-bar-extract-frame-menu]", "node action bar extract menu", visible=True)


def open_viewer_edit_menu(automation: Automation, *, rd: Any = None) -> None:
    wait_selector(automation, "[data-testid=viewer-edit-button]", "viewer edit button", visible=True)
    if rd is not None:
        rd.click_selector(automation, "[data-testid=viewer-edit-button]")
    else:
        click(automation, "[data-testid=viewer-edit-button]")
    wait_selector(automation, "[data-testid=viewer-edit-menu]", "viewer edit menu", visible=True)


def click_viewer_edit(automation: Automation, action_key: str, *, rd: Any = None) -> None:
    open_viewer_edit_menu(automation, rd=rd)
    item_sel = f"[data-testid=viewer-edit-{action_key}]"
    wait_selector(automation, item_sel, f"viewer edit {action_key}", visible=True)
    if rd is not None:
        rd.click_selector(automation, item_sel)
    else:
        click(automation, item_sel)


def open_viewer_stage_edit_submenu(automation: Automation, *, rd: Any = None) -> None:
    wait_selector(automation, "[data-testid=viewer-stage-edit]", "viewer stage edit submenu trigger", visible=True)
    if rd is not None:
        r = rect_of(automation, "[data-testid=viewer-stage-edit]")
        rd.move_pointer(automation, r["left"] + r["width"] * 0.5, r["top"] + r["height"] * 0.5)
    else:
        press_key(automation, "[data-testid=viewer-stage-edit]", "ArrowRight", code="ArrowRight", focus=True)
    wait_selector(automation, "[data-testid=viewer-stage-edit-menu]", "viewer stage edit submenu", visible=True)


def import_node_media(automation: Automation, node_id: str, path: Path) -> str:
    prev = get_node(automation, node_id)["current_asset_id"]
    install_native_responses(automation, {"MediaFiles.ChooseImage": str(path), "MediaFiles.ChooseMedia": str(path)})
    node_context(automation, node_id, "node-context-replace" if prev else "node-context-import")
    wait_for(automation, f"return (await window.mygo.call('Nodes.GetNode',{json.dumps(node_id)})).current_asset_id!=={json.dumps(prev)};", f"media import {node_id}")
    return str(get_node(automation, node_id)["current_asset_id"])


def node_flow_position(automation: Automation, node_id: str) -> dict[str, float]:
    return automation.eval(
        f"const m=new DOMMatrixReadOnly(getComputedStyle(document.querySelector('[data-id=\"{node_id}\"]')).transform);return {{x:m.m41,y:m.m42}};"
    )


def wait_node_positions(
    automation: Automation,
    positions: dict[str, tuple[float, float]],
    label: str = "node positions",
    *,
    tolerance: float = 1.0,
    timeout: float = 10.0,
) -> None:
    """等待指定节点在 DOM transform 矩阵中的画布坐标收敛到目标位置容差内"""
    if not positions:
        return
    expected = {nid: [float(x), float(y)] for nid, (x, y) in positions.items()}
    wait_for(
        automation,
        f"const exp={json.dumps(expected)},tol={float(tolerance)};"
        "return Object.entries(exp).every(([id,[wx,wy]])=>{"
        "const el=document.querySelector('.react-flow__node[data-id=\"'+CSS.escape(id)+'\"]');if(!el)return false;"
        "const m=new DOMMatrixReadOnly(getComputedStyle(el).transform);"
        "return Number.isFinite(m.m41)&&Number.isFinite(m.m42)&&Math.abs(m.m41-wx)<=tol&&Math.abs(m.m42-wy)<=tol;});",
        label,
        timeout=timeout,
    )


def drag_node(automation: Automation, node_id: str, dx: float, dy: float, *, inspect: Callable[[], None] | None = None) -> None:
    automation.eval(
        f"const n=document.querySelector('[data-id=\"{node_id}\"]'),r=n.getBoundingClientRect(),px=r.left+24,py=r.top+24;"
        "const b={bubbles:true,cancelable:true,view:window,button:0,buttons:1};"
        "n.dispatchEvent(new MouseEvent('mousedown',{...b,clientX:px,clientY:py}));"
        "window.dispatchEvent(new MouseEvent('mousemove',{...b,clientX:px+4,clientY:py+4}));"
        "await new Promise(res=>requestAnimationFrame(()=>requestAnimationFrame(res)));"
        f"window.dispatchEvent(new MouseEvent('mousemove',{{...b,clientX:px+{dx},clientY:py+{dy}}}));"
        "await new Promise(res=>requestAnimationFrame(()=>requestAnimationFrame(res)));return true;"
    )
    if inspect is not None:
        inspect()
    automation.eval(
        f"const r=document.querySelector('[data-id=\"{node_id}\"]').getBoundingClientRect();"
        "window.dispatchEvent(new MouseEvent('mouseup',{bubbles:true,cancelable:true,view:window,button:0,buttons:0,clientX:r.left+24,clientY:r.top+24}));"
        "await new Promise(res=>requestAnimationFrame(()=>requestAnimationFrame(res)));return true;"
    )


def connect_nodes(automation: Automation, source_id: str, target_id: str) -> None:
    wait_for(automation, f"return !!document.querySelector('[data-id=\"{source_id}\"] .source')&&!!document.querySelector('[data-id=\"{target_id}\"] .target');", "handles")
    wait_for(
        automation,
        f"return [{json.dumps(source_id)},{json.dumps(target_id)}].every(id=>{{"
        "const el=document.querySelector('[data-id=\"'+id+'\"] .react-flow__handle'),r=el.getBoundingClientRect();"
        "return getComputedStyle(el).visibility==='visible'&&document.elementFromPoint(r.x+r.width/2,r.y+r.height/2)===el;});",
        "visible measured handles",
    )
    automation.eval(
        "await new Promise(res=>requestAnimationFrame(()=>requestAnimationFrame(res)));"
        f"const s=document.querySelector('[data-id=\"{source_id}\"] .source'),t=document.querySelector('[data-id=\"{target_id}\"] .target');"
        "const a=s.getBoundingClientRect(),e=t.getBoundingClientRect(),b={bubbles:true,cancelable:true,view:window,button:0,buttons:1};"
        "s.dispatchEvent(new MouseEvent('mousedown',{...b,clientX:a.x+a.width/2,clientY:a.y+a.height/2}));await new Promise(res=>requestAnimationFrame(res));"
        "t.dispatchEvent(new MouseEvent('mousemove',{...b,clientX:e.x+e.width/2,clientY:e.y+e.height/2}));await new Promise(res=>requestAnimationFrame(res));"
        "t.dispatchEvent(new MouseEvent('mouseup',{...b,buttons:0,clientX:e.x+e.width/2,clientY:e.y+e.height/2}));return true;"
    )


def wait_edges_and_refs(automation: Automation, edge_count: int, expected_refs: dict[str, int], *, check_config: bool = True) -> None:
    config_js = "if((await window.mygo.call('Nodes.GetNodeConfig',id)).references.length!==cnt)return false;" if check_config else ""
    wait_for(
        automation,
        f"for(const [id,cnt] of Object.entries({json.dumps(expected_refs)})){{"
        f"if((await window.mygo.call('Nodes.GetNode',id)).node_references.length!==cnt)return false;{config_js}}}"
        f"return document.querySelectorAll('.react-flow__edge').length==={edge_count};",
        "edges and references",
    )


def canvas_key(automation: Automation, key: str, *, control: bool = False, shift: bool = False) -> None:
    press_key(automation, ".ticket-canvas", key, control=control, shift=shift, focus=True)


# --- Tiptap 文本编辑器 ---

def open_text_editor(automation: Automation, node_id: str) -> None:
    automation.eval(
        f"const n=document.querySelector('[data-id=\"{node_id}\"]'),r=n.getBoundingClientRect();"
        "n.dispatchEvent(new MouseEvent('dblclick',{bubbles:true,cancelable:true,view:window,detail:2,clientX:r.left+24,clientY:r.top+24}));return true;"
    )
    wait_selector(automation, ".text-editor-window .tiptap", "Tiptap editor")


def type_in_editor(automation: Automation, text: str) -> None:
    automation.eval(
        "const ed=document.querySelector('.text-editor-window .tiptap');ed.focus();"
        "const s=window.getSelection(),rg=document.createRange();rg.selectNodeContents(ed);rg.collapse(false);"
        f"s.removeAllRanges();s.addRange(rg);document.execCommand('insertText',false,{json.dumps(text)});return true;"
    )


def replace_editor_text(automation: Automation, text: str) -> None:
    automation.eval(
        f"const ed=document.querySelector('.text-editor-window .tiptap');ed.focus();document.execCommand('selectAll');document.execCommand('insertText',false,{json.dumps(text)});return true;"
    )


def close_text_editor(automation: Automation) -> None:
    click(automation, "[data-testid=close-text-editor]")
    wait_selector(automation, ".text-editor-window", "text editor close", absent=True)


# --- 生成面板、供应商、资源库、查看器与任务 ---

def open_config(automation: Automation, node_id: str, *, click_fraction: tuple[float, float] = (0.5, 0.5)) -> None:
    sel = f'[data-id="{node_id}"] .node-main-card'
    ready = f"const c=document.querySelector({json.dumps(sel)});if(!c)return false;const r=c.getBoundingClientRect(),h=document.elementFromPoint(r.left+r.width/2,r.top+r.height/2);return r.width>80&&Boolean(h?.closest({json.dumps(sel)}));"
    if not automation.eval(ready):
        click(automation, "[data-testid=zoom-fit]")
        wait_viewport_stable(automation, f"zoom-fit for config {node_id}", timeout=5.0)
    wait_for(automation, ready, f"config target {node_id}")
    real_click(automation, sel, x_fraction=click_fraction[0], y_fraction=click_fraction[1])
    wait_for(automation, f"return document.querySelector('[data-testid=node-configuration-dock]')?.dataset.nodeId==={json.dumps(node_id)};", f"config dock {node_id}")
    wait_settled(automation, "[data-testid=node-configuration-dock]", f"config dock {node_id} settled", timeout=5.0)


def close_config(automation: Automation) -> None:
    automation.eval(
        "const el=document.querySelector('[data-testid=node-configuration-dock]');"
        "if(el){el.dispatchEvent(new KeyboardEvent('keydown',{key:'Escape',code:'Escape',bubbles:true,cancelable:true}));}"
        "return true;"
    )
    wait_selector(automation, "[data-testid=node-configuration-dock]", "config close", absent=True)


def wait_config_idle(automation: Automation) -> None:
    wait_for(
        automation,
        "const d=document.querySelector('[data-testid=node-configuration-dock]');return d&&d.dataset.configDirty==='false'&&d.dataset.configSaving==='false';",
        "configuration idle",
    )


def set_prompt(automation: Automation, value: str) -> None:
    automation.eval(
        "const ed=document.querySelector('[data-testid=node-configuration-dock] [data-testid=configuration-prompt-input]')?.editor;if(!ed||!ed.isEditable)throw new Error('prompt editor unavailable');"
        f"const doc={{type:'doc',content:{json.dumps(value)}.split('\\n').map(l=>l?{{type:'paragraph',content:[{{type:'text',text:l}}]}}:{{type:'paragraph'}})}};"
        "ed.commands.setContent(doc,{emitUpdate:true});ed.commands.focus('end');return true;"
    )


def config_prompt_text(config: dict[str, Any]) -> str:
    """拼接结构化草稿提示词中的文本 token；引用 token 由对应协议在提交时编译"""
    return "".join(token.get("text", "") for token in config.get("prompt") or [] if token.get("type") == "text")


def config_prompt_refs(config: dict[str, Any]) -> list[dict[str, Any]]:
    return [token for token in config.get("prompt") or [] if token.get("type") == "ref"]


def prompt_pills(automation: Automation) -> list[dict[str, Any]]:
    return automation.eval(
        "return [...document.querySelectorAll('[data-testid=prompt-ref-pill]')].map(el=>({"
        "slotID:el.dataset.slotId||'',"
        "label:(el.querySelector('span.truncate')?.textContent??el.textContent??'').trim(),"
        "valid:el.dataset.valid==='true'}));"
    )


def prompt_mention_items(automation: Automation) -> list[dict[str, Any]]:
    return automation.eval(
        "return [...document.querySelectorAll('[data-testid=prompt-mention-item]')].map(el=>({"
        "slotID:el.dataset.slotId||'',"
        "text:(el.textContent??'').replace(/\\s+/g,' ').trim(),"
        "active:el.dataset.active==='true'}));"
    )


def type_prompt_text(automation: Automation, value: str) -> None:
    """在提示词编辑器当前光标处插入文本并触发 update，不移动既有选区"""
    automation.eval(
        "const ed=document.querySelector('[data-testid=node-configuration-dock] [data-testid=configuration-prompt-input]')?.editor;if(!ed||!ed.isEditable)throw new Error('prompt editor unavailable');"
        f"ed.view.dispatch(ed.state.tr.insertText({json.dumps(value)}).scrollIntoView());return true;"
    )


def type_prompt_mention(automation: Automation, query: str = "") -> None:
    """在提示词编辑器末尾键入 @ 查询并等待候选菜单"""
    automation.eval(
        "const ed=document.querySelector('[data-testid=node-configuration-dock] [data-testid=configuration-prompt-input]')?.editor;if(!ed||!ed.isEditable)throw new Error('prompt editor unavailable');"
        f"ed.commands.focus('end');ed.commands.insertContent({json.dumps('@' + query)});return true;"
    )
    wait_selector(automation, "[data-testid=prompt-mention-menu]", "prompt mention menu")


def prompt_editor_key(automation: Automation, key: str) -> None:
    automation.eval(
        "const ed=document.querySelector('[data-testid=node-configuration-dock] [data-testid=configuration-prompt-input]')?.editor;if(!ed)throw new Error('prompt editor unavailable');"
        f"ed.view.dom.dispatchEvent(new KeyboardEvent('keydown',{{key:{json.dumps(key)},code:{json.dumps(key)},bubbles:true,cancelable:true}}));return true;"
    )


def insert_prompt_ref(automation: Automation, query: str = "", *, item_index: int = 0) -> None:
    """通过 @ 候选菜单追加一条行内引用，item_index 为候选序号"""
    type_prompt_mention(automation, query)
    for _ in range(item_index):
        prompt_editor_key(automation, "ArrowDown")
    prompt_editor_key(automation, "Enter")
    wait_selector(automation, "[data-testid=prompt-mention-menu]", "prompt mention menu close", absent=True)


def caret_after_last_prompt_ref(automation: Automation) -> None:
    automation.eval(
        "const ed=document.querySelector('[data-testid=node-configuration-dock] [data-testid=configuration-prompt-input]')?.editor;if(!ed)throw new Error('prompt editor unavailable');"
        "let pos=null;ed.state.doc.descendants((n,p)=>{if(n.type.name==='promptRef')pos=p+n.nodeSize;});"
        "if(pos===null)throw new Error('prompt ref missing');ed.commands.setTextSelection(pos);ed.commands.focus();return true;"
    )


def rename_node(automation: Automation, node_id: str, name: str) -> None:
    automation.eval(
        f"const l=document.querySelector('[data-testid=node-name-label-floating-{node_id}]');if(!l)throw new Error('missing node name label');"
        "const r=l.getBoundingClientRect();l.dispatchEvent(new MouseEvent('dblclick',{bubbles:true,cancelable:true,view:window,detail:2,"
        "clientX:r.left+r.width/2,clientY:r.top+r.height/2}));return true;"
    )
    selector = f"[data-testid=node-name-input-floating-{node_id}]"
    wait_selector(automation, selector, "node name input")
    automation.eval(
        f"const i=document.querySelector({json.dumps(selector)});i.focus();"
        f"Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set.call(i,{json.dumps(name)});"
        f"i.dispatchEvent(new InputEvent('input',{{bubbles:true,inputType:'insertText',data:{json.dumps(name)}}}));"
        "i.dispatchEvent(new KeyboardEvent('keydown',{key:'Enter',code:'Enter',keyCode:13,bubbles:true,cancelable:true}));return true;"
    )
    wait_for(automation, f"return (await window.mygo.call('Nodes.GetNode',{json.dumps(node_id)})).name==={json.dumps(name)};", f"node renamed {name}")


def append_prompt(automation: Automation, value: str) -> None:
    automation.eval(
        "const ed=document.querySelector('[data-testid=node-configuration-dock] [data-testid=configuration-prompt-input]')?.editor;if(!ed||!ed.isEditable)throw new Error('prompt editor unavailable');"
        f"ed.commands.focus('end');const {{from,to}}=ed.state.selection;ed.view.dispatch(ed.state.tr.insertText({json.dumps(value)},from,to).scrollIntoView());return true;"
    )


def prompt_text(automation: Automation) -> str:
    return str(
        automation.eval(
            "const ed=document.querySelector('[data-testid=node-configuration-dock] [data-testid=configuration-prompt-input]')?.editor;if(!ed)return '';"
            "const t=n=>n.type==='text'?(n.text??''):n.type==='hardBreak'?'\\n':(n.content??[]).map(t).join('');return (ed.getJSON().content??[]).map(t).join('\\n');"
        )
    )


def wait_config(automation: Automation, node_id: str, predicate: Callable[[dict[str, Any]], bool], label: str, *, timeout: float = 10.0) -> dict[str, Any]:
    return wait_until(lambda: (d := get_config(automation, node_id)) if predicate(d := get_config(automation, node_id)) else None, label, timeout=timeout)


def choose_model(automation: Automation, provider_id: str, model_id: str) -> None:
    click(automation, "[data-testid=configuration-model-trigger]")
    sel = f"[data-provider-id={json.dumps(provider_id)}][data-model-id={json.dumps(model_id)}]"
    wait_for(
        automation,
        f"return Boolean(document.querySelector({json.dumps(sel)}) || document.querySelector('[data-testid=configuration-switch-model-row]'));",
        f"model popover for {model_id}",
    )
    if exists(automation, "[data-testid=configuration-switch-model-row]"):
        click(automation, "[data-testid=configuration-switch-model-row]")
    wait_selector(automation, sel, f"model option {model_id}")
    click(automation, sel)
    nid = automation.eval("return document.querySelector('[data-testid=node-configuration-dock]').dataset.nodeId;")
    wait_config(automation, nid, lambda d: d.get("provider_id") == provider_id and d.get("model_id") == model_id, f"model {model_id}")
    wait_for(
        automation,
        "const t=document.querySelector('[data-testid=configuration-model-trigger]');"
        "return t?.getAttribute('aria-expanded')!=='true' || Boolean(document.querySelector('[data-testid=configuration-effort-view]'));",
        "model switch popover settled",
    )
    if automation.eval("return document.querySelector('[data-testid=configuration-model-trigger]')?.getAttribute('aria-expanded')==='true';"):
        click(automation, "[data-testid=configuration-model-trigger]")
    wait_for(
        automation,
        "const t=document.querySelector('[data-testid=configuration-model-trigger]');"
        "return t?.getAttribute('aria-expanded')!=='true' && !document.querySelector('[data-testid=configuration-model-popover]');",
        "model popover close",
    )


def open_settings(automation: Automation, section: str = "general") -> None:
    if not exists(automation, "[data-testid=settings-modal]"):
        if exists(automation, "[data-testid=workspace-settings-button]"):
            click(automation, "[data-testid=workspace-settings-button]")
        else:
            click(automation, "[data-testid=open-settings-button]")
        wait_selector(automation, "[data-testid=settings-modal]", "settings modal", visible=True)
    nav = f"[data-testid=settings-nav-{section}]"
    wait_selector(automation, nav, f"settings nav {section}")
    is_active = f"return document.querySelector({json.dumps(nav)})?.getAttribute('aria-current')==='page';"
    if not automation.eval(is_active):
        click(automation, nav)
        wait_for(automation, is_active, f"settings section {section}")


def close_settings(automation: Automation) -> None:
    if exists(automation, "[data-testid=settings-modal]"):
        click(automation, "[data-testid=settings-close-button]")
        wait_selector(automation, "[data-testid=settings-modal]", "settings modal close", absent=True)


def open_provider_manager(automation: Automation) -> None:
    open_settings(automation, "providers")
    wait_for(
        automation,
        "return !!document.querySelector('[data-testid=provider-detail-form],[data-testid=providers-empty-state],[data-testid=providers-protection-banner],[data-testid=providers-picker]');",
        "providers pane data",
    )


def close_provider_manager(automation: Automation) -> None:
    close_settings(automation)


def open_library(automation: Automation, scope: str | None = None) -> None:
    if not exists(automation, "[data-testid=library-modal]"):
        click(automation, "[data-testid=toolbar-library]")
        wait_selector(automation, "[data-testid=library-modal]", "library modal")
    if scope is not None:
        tid = {"project": "library-tab-project", "global": "library-tab-global", "assets": "library-tab-assets"}[scope]
        active = f"return !!document.querySelector('[data-testid={tid}]')?.hasAttribute('data-active');"
        if not automation.eval(active):
            click(automation, f"[data-testid={tid}]")
            wait_for(automation, active, f"library tab {scope}")


def close_library(automation: Automation) -> None:
    automation.eval(
        "const el=document.querySelector('[data-testid=library-modal]');"
        "if(el){el.dispatchEvent(new KeyboardEvent('keydown',{key:'Escape',code:'Escape',bubbles:true,cancelable:true}));}"
        "return true;"
    )
    wait_selector(automation, "[data-testid=library-modal]", "library modal close", absent=True)


def open_viewer(automation: Automation, node_id: str | None = None, *, timeout: float = 10.0) -> None:
    if node_id is not None:
        sel = f'[data-id="{node_id}"] .node-main-card'
        double_click(automation, sel, guard=sel)
    wait_selector(automation, "[aria-label=媒体查看器]", "media viewer", timeout=timeout)


def close_viewer(automation: Automation) -> None:
    if exists(automation, "[aria-label=媒体查看器]"):
        click(automation, "[data-testid=media-viewer] [aria-label=关闭]")
        wait_selector(automation, "[aria-label=媒体查看器]", "media viewer close", absent=True)


def wait_node_lock(automation: Automation, node_id: str, *, locked: bool = True, timeout: float = 15.0) -> None:
    cmp = "==='true'" if locked else "!=='true'"
    wait_for(automation, f"const n=document.querySelector('[data-id=\"{node_id}\"] .canvas-node');return Boolean(n)&&n.dataset.taskLocked{cmp};", f"node lock {node_id}", timeout=timeout)


def wait_task(automation: Automation, project_id: str, predicate: Callable[[dict[str, Any]], bool], label: str, *, timeout: float = 20.0) -> dict[str, Any]:
    return wait_until(lambda: next((t for t in mygo_call(automation, "Generation.GetProjectTasksSnapshot", project_id, 50)["list_tasks"] if predicate(t)), None), label, timeout=timeout)


def wait_settled(
    automation: Automation,
    selector: str,
    label: str | None = None,
    *,
    include_ancestors: bool = False,
    check_opacity: bool = True,
    timeout: float = 10.0,
) -> None:
    """等待元素可见、非零尺寸、可选完全不透明且无有限运行中动画，并额外等待双 rAF 收敛"""
    sel = json.dumps(selector)
    opacity_js = "if(Number(cs.opacity)<0.999)return false;" if check_opacity else ""
    next_js = "cur.parentElement" if include_ancestors else "null"
    wait_for(
        automation,
        f"const el=document.querySelector({sel});if(!el)return false;"
        "const r=el.getBoundingClientRect(),cs=getComputedStyle(el);"
        "if(r.width<=0||r.height<=0||cs.visibility==='hidden'||cs.display==='none')return false;"
        f"{opacity_js}"
        f"for(let cur=el;cur;cur={next_js}){{"
        "const running=cur.getAnimations?cur.getAnimations().some(a=>a.playState==='running'&&a.effect?.getComputedTiming?.().iterations!==Infinity):false;"
        "if(running)return false;}"
        "return true;",
        label or f"{selector} settled",
        timeout=timeout,
    )
    automation.eval("await new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r)));return true;")


def wait_dialog_settled(automation: Automation, selector: str, label: str = "dialog settled") -> None:
    wait_settled(automation, selector, label)


def read_tooltip(automation: Automation, selector: str, label: str, *, expected: str | None = None) -> str:
    sel = json.dumps(selector)
    automation.eval(
        f"const el=document.querySelector({sel});if(!el)throw new Error('missing '+{sel});"
        "const rect=el.getBoundingClientRect();"
        "const base={cancelable:true,view:window,clientX:rect.left+rect.width/2,clientY:rect.top+rect.height/2,pointerType:'mouse'};"
        "el.dispatchEvent(new PointerEvent('pointerover',{...base,bubbles:true}));"
        "el.dispatchEvent(new MouseEvent('mouseover',{...base,bubbles:true}));"
        "el.dispatchEvent(new PointerEvent('pointerenter',{...base,bubbles:false}));"
        "el.dispatchEvent(new MouseEvent('mouseenter',{...base,bubbles:false}));"
        "el.dispatchEvent(new PointerEvent('pointermove',{...base,bubbles:true}));"
        "el.dispatchEvent(new MouseEvent('mousemove',{...base,bubbles:true}));"
        "return true;"
    )
    cond = (
        f"const ts=document.querySelectorAll('.ui-tooltip-popup');return ts.length>0&&ts[ts.length-1].textContent.trim()==={json.dumps(expected)};"
        if expected is not None
        else "const ts=document.querySelectorAll('.ui-tooltip-popup');return ts.length>0&&ts[ts.length-1].textContent.trim().length>0;"
    )
    wait_for(automation, cond, label, timeout=5.0)
    text = automation.eval(
        "const ts=document.querySelectorAll('.ui-tooltip-popup');return ts[ts.length-1]?.textContent??'';"
    )
    automation.eval(
        f"const el=document.querySelector({sel});"
        "if(el){"
        "const base={cancelable:true,view:window,pointerType:'mouse'};"
        "el.dispatchEvent(new PointerEvent('pointerout',{...base,bubbles:true}));"
        "el.dispatchEvent(new MouseEvent('mouseout',{...base,bubbles:true}));"
        "el.dispatchEvent(new PointerEvent('pointerleave',{...base,bubbles:false}));"
        "el.dispatchEvent(new MouseEvent('mouseleave',{...base,bubbles:false}));"
        "}"
        "return true;"
    )
    wait_for(
        automation,
        "return document.querySelectorAll('.ui-tooltip-popup').length===0;",
        f"{label} closed",
        timeout=5.0,
    )
    return text
