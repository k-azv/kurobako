#!/usr/bin/env python3
"""隔离无头桌面中验证系统减弱动态效果偏好驱动文本编辑器即时关闭"""

import importlib.util
import json
import subprocess
import time
from pathlib import Path

import e2e_harness as harness

_spec = importlib.util.spec_from_file_location(
    "ticket02", Path(__file__).with_name("e2e-ticket02.py")
)
canvas = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(canvas)

_remote = None
_env = None


def prepare_environment(_temp_path, env):
    global _env
    _env = env
    for gtk in ("gtk-3.0", "gtk-4.0"):
        settings = Path(env["XDG_CONFIG_HOME"]) / gtk / "settings.ini"
        settings.parent.mkdir(parents=True, exist_ok=True)
        settings.write_text("[Settings]\ngtk-enable-animations=false\n")
    env["GSETTINGS_BACKEND"] = "keyfile"
    env["GIO_USE_VFS"] = "local"
    subprocess.run(
        ["gsettings", "set", "org.gnome.desktop.interface", "enable-animations", "false"],
        env=env,
        check=True,
    )


def start_remote_desktop(env):
    import dbus

    name = "org.gnome.Mutter.RemoteDesktop"
    subprocess.run(["gdbus", "wait", "--session", "--timeout", "10", name], env=env, check=True)
    bus = dbus.bus.BusConnection(env["DBUS_SESSION_BUS_ADDRESS"])
    remote = dbus.Interface(bus.get_object(name, "/org/gnome/Mutter/RemoteDesktop"), name)
    session = dbus.Interface(
        bus.get_object(name, remote.CreateSession(timeout=5)), name + ".Session"
    )
    session.Start(timeout=5)
    return bus, session


def stop_remote_desktop(*_args):
    global _remote
    if _remote is None:
        return
    bus, session = _remote
    _remote = None
    try:
        session.Stop(timeout=5)
    except Exception:
        pass
    bus.close()


def press_tab(session):
    import dbus

    session.NotifyKeyboardKeycode(dbus.UInt32(15), True, timeout=5)
    time.sleep(0.05)
    session.NotifyKeyboardKeycode(dbus.UInt32(15), False, timeout=5)


def assert_reduced_motion(automation, label):
    harness.wait_for(
        automation,
        "return matchMedia('(prefers-reduced-motion: reduce)').matches===true",
        label,
    )


def run_flow(automation, window, _pid, screenshot):
    global _remote
    project = harness.create_project(automation, f"E2E 减弱动态 {time.strftime('%H%M%S')}")
    assert_reduced_motion(automation, "reduced motion preference before editing")
    _remote = start_remote_desktop(_env)

    canvas.add_node(automation, "text")
    harness.wait_for(
        automation,
        "return document.querySelectorAll('.react-flow__node').length===1",
        "text node",
    )
    node_id = canvas.node_ids(automation)[0]

    frames = automation.eval(
        f"""
        const node=document.querySelector('[data-id="{node_id}"]');
        const bounds=node.getBoundingClientRect();
        node.dispatchEvent(new MouseEvent('dblclick',{{
          bubbles:true,cancelable:true,view:window,detail:2,
          clientX:bounds.left+24,clientY:bounds.top+24,
        }}));
        const transforms=[];
        let surface=null;
        const deadline=performance.now()+1000;
        while(!(surface=document.querySelector('.text-editor-window'))&&
          performance.now()<deadline){{
          await new Promise(requestAnimationFrame);
        }}
        if(!surface)return {{mounted:false,transforms}};
        for(let index=0;index<3;index+=1){{
          transforms.push(getComputedStyle(surface).transform);
          await new Promise(requestAnimationFrame);
          surface=document.querySelector('.text-editor-window');
          if(!surface)break;
        }}
        return {{mounted:true,transforms}};
        """
    )
    harness.wait_for(
        automation,
        "return !!document.querySelector('.text-editor-window .tiptap')",
        "Tiptap editor",
    )
    assert frames["mounted"], frames
    assert frames["transforms"], frames
    assert all(
        transform in ("none", "matrix(1, 0, 0, 1, 0, 0)")
        for transform in frames["transforms"]
    ), frames

    editor_style = automation.eval(
        """
        const button=document.querySelector('[data-testid=close-text-editor]');
        if(!button)throw new Error('missing done button');
        const style=getComputedStyle(button);
        return {
          borderStyle:style.borderTopStyle,
          borderWidth:style.borderTopWidth,
          borderColor:style.borderTopColor,
          backgroundColor:style.backgroundColor,
          color:style.color,
          fontSize:style.fontSize,
          fontWeight:style.fontWeight,
          height:style.height,
          borderRadius:style.borderRadius,
          padding:style.padding,
        };
        """
    )
    assert editor_style["borderStyle"] == "solid", editor_style
    assert editor_style["borderWidth"] == "1px", editor_style
    assert editor_style["backgroundColor"] == "rgba(255, 255, 255, 0.06)", editor_style
    assert editor_style["color"] == "rgb(244, 246, 250)", editor_style
    assert editor_style["fontSize"] == "11px", editor_style
    assert editor_style["fontWeight"] == "700", editor_style
    assert editor_style["height"] == "28px", editor_style
    assert editor_style["borderRadius"] == "999px", editor_style

    canvas.type_in_editor(automation, "减弱动态效果正文")
    timing = automation.eval(
        """
        const start=performance.now();
        document.querySelector('[data-testid=close-text-editor]').click();
        let removed=false;
        while(performance.now()-start<300){
          await new Promise(requestAnimationFrame);
          if(!document.querySelector('.text-editor-window')){removed=true;break;}
        }
        const elapsed=performance.now()-start;
        await window.kurobakoFlushPending();
        return {removed,elapsed,inert:document.getElementById('root').inert};
        """
    )
    assert timing["removed"], timing
    assert timing["elapsed"] < 320, timing

    harness.wait_for(
        automation,
        "return !document.querySelector('.text-editor-window') && "
        "document.getElementById('root').inert===false",
        "focus released after reduced-motion close",
    )
    saved = automation.eval(
        f"return (await window.mygo.call('Nodes.GetNode',{json.dumps(node_id)})).text_body"
    )
    assert saved == "减弱动态效果正文", saved

    canvas.open_node_editor(automation, node_id)
    reopened = automation.eval(
        "return document.querySelector('.text-editor-window .tiptap')?.innerText ?? ''"
    )
    assert "减弱动态效果正文" in reopened, reopened
    canvas.close_editor(automation)

    automation.eval("document.querySelector('[data-testid=back-to-projects]').click();return true")
    harness.wait_for(
        automation,
        "return !!document.querySelector('[data-testid=project-search-input]')",
        "project home",
    )
    automation.eval(
        f"document.querySelector('[data-testid=open-project-{project}]').focus();return true"
    )
    rename_id = f"rename-project-{project}"
    for _attempt in range(3):
        press_tab(_remote[1])
        time.sleep(0.2)
        if automation.eval("return document.activeElement?.getAttribute('data-testid')") == rename_id:
            break
    else:
        raise AssertionError("trusted Tab did not reach the card rename control")

    harness.capture_window(automation, window, screenshot)
    automation.menu("文件", "退出 Kurobako")
    return project, "E2E 减弱动态", None


def verify_restart(automation, project_id, name, _state):
    harness.wait_for(
        automation,
        "return !!document.querySelector('[data-testid=project-list]')",
        "project list after restart",
    )
    assert_reduced_motion(automation, "reduced motion preference after restart")
    automation.eval(
        f"document.querySelector('[data-testid=open-project-{project_id}]').click();return true"
    )
    harness.wait_for(
        automation,
        "return !!document.querySelector('.ticket-canvas')",
        "workspace after restart",
    )
    node_id = canvas.node_ids(automation)[0]
    canvas.open_node_editor(automation, node_id)
    reopened = automation.eval(
        "return document.querySelector('.text-editor-window .tiptap')?.innerText ?? ''"
    )
    assert "减弱动态效果正文" in reopened, reopened
    canvas.close_editor(automation)
    automation.menu("文件", "退出 Kurobako")


if __name__ == "__main__":
    try:
        raise SystemExit(
            harness.main(
                "reduced-motion-editor",
                run_flow,
                verify_restart,
                after_run=stop_remote_desktop,
                prepare_environment=prepare_environment,
            )
        )
    finally:
        stop_remote_desktop()
