#!/usr/bin/env python3
import base64
import importlib.util
import http.server
import json
import os
import re
import sqlite3
import subprocess
import tempfile
import threading
import time
from pathlib import Path

spec = importlib.util.spec_from_file_location(
    "ticket04", Path(__file__).with_name("e2e-ticket04.py")
)
previous = importlib.util.module_from_spec(spec)
spec.loader.exec_module(previous)
import e2e_harness as harness

spec = importlib.util.spec_from_file_location(
    "ticket03", Path(__file__).with_name("e2e-ticket03.py")
)
references = importlib.util.module_from_spec(spec)
spec.loader.exec_module(references)

LONG_MEDIA_PROVIDER_NAME = (
    "跨区域低延迟官方媒体服务商完整可读超长名称验收账号"
)


def click(automation, selector):
    previous.click(automation, selector)


def wait_for_generation_failure(automation, label):
    harness.wait_for(
        automation,
        "const dock=document.querySelector('[data-testid=node-configuration-dock]');"
        "const message=(dock?.querySelector('.configuration-feedback')?.textContent||'')+"
        "(dock?.querySelector('.task-failure-details p')?.textContent||'');"
        "return (message.includes('所选模型的执行服务不可用')||"
        "message.includes('非回环网络请求已被拦截')) && "
        "!dock?.querySelector('.configuration-notice')",
        label,
    )
    details = "[data-testid=node-configuration-dock] .task-failure-details"
    if automation.eval(f"return !!document.querySelector('{details}')"):
        click(automation, f"{details} summary")
        harness.wait_for(
            automation,
            f"return !!document.querySelector('{details}[open] p')",
            f"{label} technical details",
        )


def delete_button_style(automation):
    return automation.eval(
        """
        const button=document.querySelector(
          '[data-testid=provider-delete-button]'
        );
        const style=getComputedStyle(button);
        return {
          className:button.className,
          color:style.color,
          background:style.backgroundColor,
          border:style.borderTopColor,
        }
        """
    )


def rgb_channels(value):
    match = re.fullmatch(
        r"rgba?\((\d+),\s*(\d+),\s*(\d+)(?:,\s*[\d.]+)?\)",
        value,
    )
    assert match, value
    return tuple(int(channel) for channel in match.groups())


def contrast_ratio(foreground, background):
    def luminance(value):
        channels = [channel / 255 for channel in rgb_channels(value)]
        linear = [
            channel / 12.92
            if channel <= 0.04045
            else ((channel + 0.055) / 1.055) ** 2.4
            for channel in channels
        ]
        return 0.2126 * linear[0] + 0.7152 * linear[1] + 0.0722 * linear[2]

    lighter, darker = sorted(
        (luminance(foreground), luminance(background)),
        reverse=True,
    )
    return (lighter + 0.05) / (darker + 0.05)


def assert_dock_bounds(geometry, allow_subpixel=False):
    width = geometry.get("dockWidth", geometry.get("width"))
    assert width is not None, geometry
    tolerance = 1 if allow_subpixel else 0
    minimum = min(556, geometry["viewportWidth"] - 32) - tolerance
    maximum = geometry["viewportWidth"] - 32 + tolerance
    assert minimum <= width <= maximum, geometry


def node_ids(automation):
    return previous.node_ids(automation)


def canvas_nodes(automation, project):
    return automation.eval(
        f"return (await window.mygo.call('Projects.GetCanvas',{json.dumps(project)})).nodes"
    )


def node_by_type(automation, project, kind):
    for record in canvas_nodes(automation, project):
        if record["node"]["type"] == kind:
            return record["node"]["id"]
    raise AssertionError(f"missing {kind} node")


def get_node(automation, node_id):
    return automation.eval(
        f"return await window.mygo.call('Nodes.GetNode',{json.dumps(node_id)})"
    )


def get_draft(automation, node_id):
    return automation.eval(
        f"return await window.mygo.call('Nodes.GetNodeDraft',{json.dumps(node_id)})"
    )


def ensure_minimax_provider(automation):
    existing = automation.eval(
        "return await window.mygo.call('Generation.ListProviders')"
    )
    for provider in existing:
        if provider["track"] == "media" and provider["preset_id"] == "minimax":
            return provider["id"]
    click(automation, "[data-testid=hud-providers-button]")
    harness.wait_for(
        automation,
        "return !!document.querySelector('[data-testid=provider-manager-dialog]')",
        "provider manager",
    )
    click(automation, "[data-testid=provider-new-button]")
    harness.set_input(automation, "provider-name-input", "MiniMax 验收账号")
    click(automation, "[data-testid=provider-save-button]")
    harness.wait_for(
        automation,
        "const values=await window.mygo.call('Generation.ListProviders');"
        "return values.some(value=>value.track==='media'&&value.preset_id==='minimax')",
        "MiniMax provider save",
    )
    provider_id = automation.eval(
        "const values=await window.mygo.call('Generation.ListProviders');"
        "return values.find(value=>value.track==='media'&&value.preset_id==='minimax').id"
    )
    click(automation, "[aria-label=关闭服务商管理]")
    harness.wait_for(
        automation,
        "return !document.querySelector('[data-testid=provider-manager-dialog]')",
        "provider manager close",
    )
    return provider_id


def open_provider_manager(automation):
    if automation.eval(
        "return !!document.querySelector("
        "'[data-testid=provider-manager-dialog]')"
    ):
        return
    click(automation, "[data-testid=hud-providers-button]")
    harness.wait_for(
        automation,
        "return !!document.querySelector("
        "'[data-testid=provider-manager-dialog]')",
        "provider manager open",
    )


def close_provider_manager(automation):
    click(automation, "[aria-label=关闭服务商管理]")
    harness.wait_for(
        automation,
        "return !document.querySelector("
        "'[data-testid=provider-manager-dialog]')",
        "provider manager close",
    )


def verify_hud_provider_click(automation):
    automation.eval(
        """
        const button=document.querySelector(
          '[data-testid=hud-providers-button]'
        );
        if(!button)throw new Error('missing HUD provider button');
        const bounds=button.getBoundingClientRect();
        const x=bounds.left+bounds.width/2;
        const y=bounds.top+bounds.height/2;
        const target=document.elementFromPoint(x,y);
        if(!target||!target.closest(
          '[data-testid=hud-providers-button]'
        ))throw new Error('HUD provider button center is not clickable');
        const base={
          bubbles:true,cancelable:true,view:window,button:0,
          clientX:x,clientY:y,detail:1,
        };
        target.dispatchEvent(new PointerEvent('pointerdown',{
          ...base,pointerId:1,pointerType:'mouse',isPrimary:true,buttons:1,
        }));
        target.dispatchEvent(new MouseEvent('mousedown',{...base,buttons:1}));
        target.dispatchEvent(new PointerEvent('pointerup',{
          ...base,pointerId:1,pointerType:'mouse',isPrimary:true,
        }));
        target.dispatchEvent(new MouseEvent('mouseup',base));
        target.dispatchEvent(new MouseEvent('click',base));
        return true
        """
    )
    harness.wait_for(
        automation,
        "return !!document.querySelector("
        "'[data-testid=provider-manager-dialog]')",
        "HUD provider dialog",
    )
    press_escape(automation, "[data-testid=provider-manager-dialog]")
    harness.wait_for(
        automation,
        "return !document.querySelector("
        "'[data-testid=provider-manager-dialog]')",
        "HUD provider dialog escape",
    )


def verify_provider_form_layout(automation):
    open_provider_manager(automation)
    click(automation, "[data-testid=provider-new-button]")
    click(automation, "[data-testid=provider-track-text]")
    harness.wait_for(
        automation,
        "return !!document.querySelector("
        "'[data-testid=provider-preset-minimax]')",
        "text provider preset controls",
    )
    click(automation, "[data-testid=provider-preset-minimax]")
    harness.wait_for(
        automation,
        "return document.querySelector("
        "'[data-testid=provider-preset-minimax]').getAttribute("
        "'aria-pressed')==='true'",
        "MiniMax text provider type",
    )
    assert not automation.eval(
        "return !!document.querySelector('.provider-preset-row')"
    ), "text provider rendered the media preset summary"
    assert automation.eval(
        "return !!document.querySelector('[data-testid=provider-site-cn]')"
    ), "MiniMax text preset is missing the site switch"
    before = automation.eval(
        """
        const button=document.querySelector(
          '[data-testid=provider-preset-minimax]'
        );
        const bounds=button.getBoundingClientRect();
        return {left:bounds.left,top:bounds.top}
        """
    )
    click(automation, "[data-testid=provider-custom]")
    harness.wait_for(
        automation,
        "return document.querySelector("
        "'[data-testid=provider-custom]').getAttribute('aria-pressed')==='true'",
        "custom text provider type",
    )
    after = automation.eval(
        """
        const button=document.querySelector(
          '[data-testid=provider-preset-minimax]'
        );
        const bounds=button.getBoundingClientRect();
        return {left:bounds.left,top:bounds.top}
        """
    )
    assert abs(before["left"] - after["left"]) < 1, (before, after)
    assert abs(before["top"] - after["top"]) < 1, (before, after)
    assert not automation.eval(
        "return !!document.querySelector('[data-testid=provider-site-cn]')"
    ), "custom text provider kept the preset site switch"
    click(automation, "[data-testid=provider-preset-minimax]")
    harness.wait_for(
        automation,
        "return !!document.querySelector('[data-testid=provider-site-cn]')",
        "MiniMax text provider site",
    )


def provider_type_geometry(automation):
    return automation.eval(
        """
        const group=document.querySelector('.provider-preset-switch');
        const preset=document.querySelector(
          '[data-testid=provider-preset-minimax]'
        );
        const custom=document.querySelector('[data-testid=provider-custom]');
        const list=document.querySelector('.provider-list');
        const editor=document.querySelector('.provider-editor');
        const rect=element=>element.getBoundingClientRect();
        return {
          viewportWidth:innerWidth,
          groupTop:rect(group).top,
          presetTop:rect(preset).top,
          customTop:rect(custom).top,
          listBottom:rect(list).bottom,
          editorTop:rect(editor).top,
        }
        """
    )


def assert_provider_type_top_stable(before, after):
    for key in ("groupTop", "presetTop", "customTop"):
        assert abs(before[key] - after[key]) < 1, (before, after)


def verify_narrow_provider_form_layout(automation):
    # Four zoom steps shrink the 1280px content viewport below 780px.
    for _ in range(4):
        automation.menu("View", "Zoom In")
    harness.wait_for(
        automation,
        "return innerWidth < 780",
        "narrow provider viewport",
    )
    try:
        before = provider_type_geometry(automation)
        assert before["viewportWidth"] < 780, before
        assert before["listBottom"] <= before["editorTop"] + 1, before

        click(automation, "[data-testid=provider-custom]")
        harness.wait_for(
            automation,
            "return document.querySelector("
            "'[data-testid=provider-custom]').getAttribute("
            "'aria-pressed')==='true'",
            "narrow custom text provider type",
        )
        custom = provider_type_geometry(automation)
        assert_provider_type_top_stable(before, custom)

        click(automation, "[data-testid=provider-preset-minimax]")
        harness.wait_for(
            automation,
            "return document.querySelector("
            "'[data-testid=provider-preset-minimax]').getAttribute("
            "'aria-pressed')==='true' && "
            "!!document.querySelector('[data-testid=provider-site-cn]')",
            "narrow MiniMax text provider type",
        )
        restored = provider_type_geometry(automation)
        assert_provider_type_top_stable(before, restored)
    finally:
        automation.menu("View", "Actual Size")
        harness.wait_for(
            automation,
            "return innerWidth === 1280 && innerHeight === 860",
            "provider viewport restore",
        )


def set_select(automation, test_id, value):
    automation.eval(
        f"""
        const select=document.querySelector(
          '[data-testid="{test_id}"]'
        );
        if(!select)throw new Error('missing select {test_id}');
        Object.getOwnPropertyDescriptor(
          HTMLSelectElement.prototype,'value'
        ).set.call(select,{json.dumps(value)});
        select.dispatchEvent(new Event('change',{{bubbles:true}}));
        return true
        """
    )


def create_provider_ui(
    automation,
    name,
    track="text",
    protocol="openai_chat",
    base_url="",
    api_key="e2e-key",
    manual_models=None,
):
    open_provider_manager(automation)
    click(automation, "[data-testid=provider-new-button]")
    if automation.eval(
        "return !!document.querySelector("
        "'[data-testid=provider-dirty-dialog][data-open]')"
    ):
        click(automation, "[data-testid=provider-dirty-discard]")
        harness.wait_for(
            automation,
            "return !document.querySelector("
            "'[data-testid=provider-dirty-dialog][data-open]')",
            "discard provider layout edits",
        )
    harness.set_input(automation, "provider-name-input", name)
    if track == "text":
        click(automation, "[data-testid=provider-track-text]")
        click(automation, "[data-testid=provider-custom]")
        set_select(automation, "provider-protocol", protocol)
    if base_url:
        automation.eval(
            "const details=document.querySelector('.provider-advanced');"
            "details.open=true;return true"
        )
        harness.set_input(automation, "provider-base-url-input", base_url)
    harness.set_input(automation, "provider-api-key-input", api_key)
    for model in manual_models or []:
        harness.set_input(automation, "provider-manual-model-input", model)
        click(automation, "[data-testid=provider-add-manual-model]")
    click(automation, "[data-testid=provider-save-button]")
    harness.wait_for(
        automation,
        "return (await window.mygo.call('Generation.ListProviders'))"
        f".some(provider=>provider.name==={json.dumps(name)})",
        f"provider {name} save",
    )
    summary = automation.eval(
        "return (await window.mygo.call('Generation.ListProviders'))"
        f".find(provider=>provider.name==={json.dumps(name)})"
    )
    return summary


def choose_model(automation, provider_id, model_id):
    click(automation, "[data-testid=configuration-model-trigger]")
    harness.wait_for(
        automation,
        f"return !!document.querySelector("
        f"'[data-provider-id={json.dumps(provider_id)}]"
        f"[data-model-id={json.dumps(model_id)}]')",
        "model option",
    )
    automation.eval(
        f"document.querySelector("
        f"'[data-provider-id={json.dumps(provider_id)}]"
        f"[data-model-id={json.dumps(model_id)}]').click();return true"
    )
    wait_draft(
        automation,
        automation.eval(
            "return document.querySelector("
            "'[data-testid=node-configuration-dock]').dataset.nodeId"
        ),
        lambda value: "value['provider_id']==="
        + json.dumps(provider_id)
        + " && value['model_id']==="
        + json.dumps(model_id),
        "model selection",
    )


def wait_save_failure(automation):
    harness.wait_for(
        automation,
        "return !!document.querySelector('.canvas-error') && "
        "document.querySelector('.canvas-error').textContent"
        ".includes('e2e draft save failure')",
        "draft save failure",
    )


def set_save_failure(pid, enabled):
    database = app_config_database(pid)
    with sqlite3.connect(database, timeout=5) as connection:
        connection.execute(
            """
            CREATE TABLE IF NOT EXISTS e2e_save_failure(
              id INTEGER PRIMARY KEY CHECK(id=1),
              enabled INTEGER NOT NULL
            )
            """
        )
        connection.execute(
            """
            INSERT INTO e2e_save_failure(id,enabled) VALUES(1,?)
            ON CONFLICT(id) DO UPDATE SET enabled=excluded.enabled
            """,
            (1 if enabled else 0,),
        )
        connection.execute(
            """
            CREATE TRIGGER IF NOT EXISTS e2e_node_config_save_failure
            BEFORE INSERT ON node_config
            WHEN (SELECT enabled FROM e2e_save_failure WHERE id=1)=1
            BEGIN
              SELECT RAISE(ABORT,'e2e draft save failure');
            END
            """
        )
        connection.commit()


def clear_save_failure(pid):
    database = app_config_database(pid)
    with sqlite3.connect(database, timeout=5) as connection:
        connection.execute("DROP TRIGGER IF EXISTS e2e_node_config_save_failure")
        connection.execute("DROP TABLE IF EXISTS e2e_save_failure")
        connection.commit()


def save_attempts(automation):
    return int(
        automation.eval(
            "return document.querySelector("
            "'[data-testid=node-configuration-dock]').dataset.saveAttempts"
        )
    )


def app_config_database(pid):
    environment = Path(f"/proc/{pid}/environ").read_bytes().split(b"\0")
    config_home = next(
        value.split(b"=", 1)[1].decode()
        for value in environment
        if value.startswith(b"XDG_CONFIG_HOME=")
    )
    return Path(config_home) / "Kurobako" / "kurobako.db"


class MediaStub(http.server.ThreadingHTTPServer):
    def __init__(self):
        self.voice_refreshes = 0
        self.requests = []
        super().__init__(("127.0.0.1", 0), MediaStubHandler)

    @property
    def base_url(self):
        return f"http://127.0.0.1:{self.server_address[1]}"


class MediaStubHandler(http.server.BaseHTTPRequestHandler):
    def log_message(self, _format, *_args):
        return

    def send_json(self, value):
        payload = json.dumps(value).encode()
        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(payload)))
        self.end_headers()
        self.wfile.write(payload)

    def do_GET(self):
        self.server.requests.append(
            {
                "method": "GET",
                "path": self.path,
                "authorization": self.headers.get("Authorization", ""),
            }
        )
        if self.path.endswith("/models"):
            self.send_json(
                {
                    "data": [
                        {"id": "remote-e2e-model"},
                        {"id": "manual-e2e-model"},
                    ]
                }
            )
            return
        self.send_error(404)

    def do_POST(self):
        length = int(self.headers.get("Content-Length", "0"))
        if length:
            self.rfile.read(length)
        self.server.requests.append(
            {
                "method": "POST",
                "path": self.path,
                "authorization": self.headers.get("Authorization", ""),
            }
        )
        if self.path.endswith("/get_voice"):
            self.server.voice_refreshes += 1
            self.send_json(
                {
                    "base_resp": {"status_code": 0, "status_msg": "ok"},
                    "system_voice": [
                        {
                            "voice_id": "stub-voice-alice",
                            "voice_name": "Alice Stub Voice",
                        }
                    ],
                    "voice_cloning": [],
                    "voice_generation": [],
                }
            )
            return
        self.send_error(404)


def wait_draft(automation, node_id, condition, label):
    expression = condition("value")
    harness.wait_for(
        automation,
        f"return (async()=>{{const value=await window.mygo.call('Nodes.GetNodeDraft',{json.dumps(node_id)});return {expression};}})()",
        label,
    )


def wait_configuration_idle(automation):
    harness.wait_for(
        automation,
        "const dock=document.querySelector("
        "'[data-testid=node-configuration-dock]');"
        "return dock && dock.dataset.draftPending==='0' && "
        "dock.dataset.draftSaving!=='true' && "
        "dock.dataset.draftPlanning!=='true'",
        "configuration draft idle",
    )


def active_mode_label(automation):
    return automation.eval(
        """
        return document.querySelector(
          '.configuration-mode-tabs button.is-active'
        )?.textContent.trim() ?? ''
        """
    )


def append_prompt_text(automation, value):
    automation.eval(
        f"""
        const input=document.querySelector(
          '.node-configuration .configuration-prompt-input'
        );
        const editor=input?.editor;
        if(!editor)throw new Error('missing prompt editor instance');
        if(!editor.isEditable)throw new Error('prompt editor is read only');
        editor.commands.focus('end');
        const {{from,to}}=editor.state.selection;
        editor.view.dispatch(
          editor.state.tr
            .insertText({json.dumps(value)},from,to)
            .scrollIntoView()
        );
        return true
        """
    )


def update_text_node_body(automation, node_id, body):
    return automation.eval(
        f"return await window.mygo.call("
        f"'Nodes.UpdateTextNodeBody',{json.dumps(node_id)},"
        f"{json.dumps(body)})"
    )


def project_task_ids(automation, project):
    tasks = automation.eval(
        f"return await window.mygo.call("
        f"'Generation.ListProjectTasks',{json.dumps(project)})"
    )
    return {task["id"] for task in tasks}


def reference_signature(draft):
    return [
        (
            slot.get("kind", ""),
            slot.get("source_node_id", ""),
            slot.get("asset_id", ""),
            slot.get("role", ""),
        )
        for slot in draft["references"]
    ]


def assert_reference_signature(draft, expected, label):
    actual = reference_signature(draft)
    assert actual == expected, f"{label}: {actual!r}"


def install_mygo_interceptor(automation, key, hold_method=None):
    held_method = json.dumps(hold_method) if hold_method else "null"
    automation.eval(
        f"""
        (() => {{
          const handler=window.webkit.messageHandlers.mygo;
          const original=handler.postMessage.bind(handler);
          const state={{
            handler,original,holdMethod:{held_method},calls:[],held:[],
            heldCalls:[],
          }};
          window[{json.dumps(key)}]=state;
          handler.postMessage=(message)=>{{
            try {{
              const payload=JSON.parse(
                message.slice(message.indexOf('{{'))
              );
              if(payload?.t==='call'&&payload.m){{
                state.calls.push(payload.m);
                if(state.holdMethod===payload.m){{
                  state.held.push(message);
                  state.heldCalls.push({{
                    method:payload.m,args:payload.a??[],
                  }});
                  return;
                }}
              }}
            }} catch {{}}
            return original(message);
          }};
          return true;
        }})()
        """
    )


def release_mygo_interceptor(automation, key):
    return automation.eval(
        f"""
        (() => {{
          const state=window[{json.dumps(key)}];
          if(!state)return {{calls:[],released:0}};
          state.handler.postMessage=state.original;
          const calls=state.calls.slice();
          const held=state.held.slice();
          const heldCalls=state.heldCalls.slice();
          state.held=[];
          state.heldCalls=[];
          delete window[{json.dumps(key)}];
          for(const message of held){{
            state.original.call(state.handler,message);
          }}
          return {{calls,heldCalls,released:held.length}};
        }})()
        """
    )


def switch_modes_immediately(automation, *labels):
    automation.eval(
        f"""
        const labels={json.dumps(list(labels))};
        for(const label of labels){{
          const button=[...document.querySelectorAll(
            '.configuration-mode-tabs button'
          )].find(element=>element.textContent.trim()===label);
          if(!button)throw new Error('missing input mode '+label);
          button.click();
          await Promise.resolve();
        }}
        return true
        """
    )


def add_node(automation, kind):
    before = set(node_ids(automation))
    click(automation, "[data-testid=toolbar-add]")
    harness.wait_for(
        automation,
        f"return !!document.querySelector('[data-testid=add-{kind}]')",
        "create menu",
    )
    click(automation, f"[data-testid=add-{kind}]")
    harness.wait_for(
        automation,
        f"return document.querySelectorAll('.react-flow__node').length==={len(before) + 1}",
        f"{kind} node creation",
    )
    return next(value for value in node_ids(automation) if value not in before)


def add_node_at(automation, kind, client_x, client_y):
    before = set(node_ids(automation))
    automation.eval(
        f"""
        const pane=document.querySelector('.react-flow__pane');
        pane.dispatchEvent(new MouseEvent('contextmenu',{{
          bubbles:true,cancelable:true,clientX:{client_x},clientY:{client_y},
        }}));
        return true
        """
    )
    harness.wait_for(
        automation,
        f"return !!document.querySelector('[data-testid=context-add-{kind}]')",
        "scene create menu",
    )
    click(automation, f"[data-testid=context-add-{kind}]")
    harness.wait_for(
        automation,
        f"return document.querySelectorAll('.react-flow__node').length==="
        f"{len(before) + 1}",
        "scene node creation",
    )
    return next(value for value in node_ids(automation) if value not in before)


def import_node_media(automation, node_id, path):
    record = get_node(automation, node_id)
    previous_asset = record["current_asset_id"]
    menu = "node-context-replace" if previous_asset else "node-context-import"
    previous.install_native_responses(
        automation,
        {
            "MediaFiles.ChooseImage": str(path),
            "MediaFiles.ChooseMedia": str(path),
        },
    )
    previous.node_context(automation, node_id, menu)
    harness.wait_for(
        automation,
        f"return (await window.mygo.call('Nodes.GetNode',{json.dumps(node_id)})).current_asset_id!=={json.dumps(previous_asset)}",
        "node media import",
    )
    return get_node(automation, node_id)["current_asset_id"]


def open_config(automation, node_id, click_fraction=(0.5, 0.5)):
    ready = automation.eval(
        f"""const node=document.querySelector('[data-id="{node_id}"] .node-main-card');
        if(!node)return false;
        const r=node.getBoundingClientRect();
        const hit=document.elementFromPoint(r.left+r.width/2,r.top+r.height/2);
        return r.width>80 && Boolean(hit?.closest('[data-id="{node_id}"] .node-main-card'))"""
    )
    if not ready:
        click(automation, "[data-testid=zoom-fit]")
        time.sleep(0.35)
    harness.wait_for(
        automation,
        f"""const node=document.querySelector('[data-id="{node_id}"] .node-main-card');
        if(!node)return false;
        const r=node.getBoundingClientRect();
        const hit=document.elementFromPoint(r.left+r.width/2,r.top+r.height/2);
        return r.width>80 && hit && Boolean(hit.closest('[data-id="{node_id}"] .node-main-card'))""",
        "configuration node ready",
    )
    selector = f'[data-id="{node_id}"] .node-main-card'
    fraction_x, fraction_y = click_fraction
    automation.eval(
        f"""
        const card=document.querySelector({json.dumps(selector)});
        if(!card)throw new Error('missing configuration node');
        const bounds=card.getBoundingClientRect();
        const x=bounds.left+bounds.width*{fraction_x};
        const y=bounds.top+bounds.height*{fraction_y};
        const target=document.elementFromPoint(x,y);
        if(!target||!target.closest({json.dumps(selector)}))throw new Error('configuration node obscured');
        const base={{bubbles:true,cancelable:true,view:window,button:0,clientX:x,clientY:y,detail:1}};
        target.dispatchEvent(new PointerEvent('pointerdown',{{...base,pointerId:1,pointerType:'mouse',isPrimary:true,buttons:1}}));
        target.dispatchEvent(new MouseEvent('mousedown',{{...base,buttons:1}}));
        target.dispatchEvent(new PointerEvent('pointerup',{{...base,pointerId:1,pointerType:'mouse',isPrimary:true}}));
        target.dispatchEvent(new MouseEvent('mouseup',base));
        target.dispatchEvent(new MouseEvent('click',base));
        return true
        """
    )
    harness.wait_for(
        automation,
        f"return document.querySelector('[data-testid=node-configuration-dock]')?.dataset.nodeId==={json.dumps(node_id)}",
        "configuration dock",
    )
    time.sleep(0.32)


close_config = harness.close_config


def set_prompt(automation, value):
    automation.eval(
        f"""
        const input=document.querySelector(
          '.node-configuration .configuration-prompt-input'
        );
        if(!input)throw new Error('missing prompt editor');
        const editor=input.editor;
        if(!editor)throw new Error('missing prompt editor instance');
        if(!editor.isEditable)throw new Error('prompt editor is read only');
        const lines={json.dumps(value)}.split('\\n');
        const nextDocument={{type:'doc',content:lines.map(line=>
          line?{{type:'paragraph',content:[{{type:'text',text:line}}]}}:{{type:'paragraph'}}
        )}};
        editor.commands.setContent(nextDocument,{{emitUpdate:true}});
        editor.commands.focus('end');
        return true
        """
    )


def prompt_text(automation):
    return automation.eval(
        """
        const input=document.querySelector(
          '.node-configuration .configuration-prompt-input'
        );
        const editor=input?.editor;
        if(!editor)return '';
        const nodeText=node=>
          node.type==='text'?(node.text??''):
          node.type==='hardBreak'?'\\n':
          (node.content??[]).map(nodeText).join('');
        return (editor.getJSON().content??[]).map(nodeText).join('\\n');
        """
    )


def press_prompt_key(automation, key, shift=False):
    code = "KeyZ" if key.lower() == "z" else "KeyY"
    key_code = 90 if key.lower() == "z" else 89
    return automation.eval(
        f"""
        const input=document.querySelector(
          '.node-configuration .configuration-prompt-input'
        );
        if(!input)throw new Error('missing prompt editor');
        input.focus();
        const event=new KeyboardEvent('keydown',{{
          key:{json.dumps(key)},code:{json.dumps(code)},
          keyCode:{key_code},which:{key_code},
          ctrlKey:true,shiftKey:{str(shift).lower()},
          metaKey:false,bubbles:true,cancelable:true,
        }});
        input.dispatchEvent(event);
        const selector='.ui-dialog,.ui-popover,.ui-select-popup,'
          +'.text-editor-window,.version-switch-dialog,'
          +"[role='dialog']:not(.node-configuration),[role='menu'],"
          +'.library-backdrop,.media-viewer';
        return {{
          prevented:event.defaultPrevented,
          sameDom:input.editor?.view.dom===input,
          overlays:[...document.querySelectorAll(selector)]
            .filter(element=>{{
              if(element.hidden)return false;
              if(element.getClientRects().length===0)return false;
              const style=getComputedStyle(element);
              return style.display!=='none'&&style.visibility!=='hidden'&&
                style.opacity!=='0';
            }})
            .map(element=>element.className),
        }}
        """
    )


def click_text(automation, selector, text):
    automation.eval(
        f"""
        const element=[...document.querySelectorAll({json.dumps(selector)})]
          .find(value=>value.textContent.trim()==={json.dumps(text)});
        if(!element)throw new Error('missing text '+{json.dumps(text)});
        element.click();
        return true
        """
    )


def select_option(automation, trigger, label):
    click(automation, trigger)
    harness.wait_for(
        automation,
        "const expected=" + json.dumps(label) + ";"
        "return [...document.querySelectorAll('[role=option]')]"
        ".some(value=>{"
        "const text=value.textContent.trim();"
        "return text===expected||text.startsWith(expected+'·')||"
        "text.startsWith(expected+' ·');"
        "})",
        f"option {label}",
    )
    automation.eval(
        f"""
        const expected={json.dumps(label)};
        const option=[...document.querySelectorAll('[role=option]')]
          .find(value=>{{
            const text=value.textContent.trim();
            return text===expected||text.startsWith(expected+'·')||
              text.startsWith(expected+' ·');
          }});
        if(!option)throw new Error('missing option '+expected);
        option.click();
        return true
        """
    )
    time.sleep(0.25)


def open_reference_picker(automation):
    click(automation, "[aria-label=添加参考素材]")
    harness.wait_for(
        automation,
        "return !!document.querySelector('[data-testid=reference-picker-dialog]')",
        "reference picker",
    )


def set_reference_search(automation, value):
    automation.eval(
        f"""
        const input=document.querySelector('[data-testid=reference-search-input]');
        if(!input)throw new Error('missing reference search input');
        const setter=Object.getOwnPropertyDescriptor(
          HTMLInputElement.prototype,'value'
        ).set;
        setter.call(input,{json.dumps(value)});
        input.dispatchEvent(new Event('input',{{bubbles:true}}));
        return true
        """
    )
    time.sleep(0.15)


def choose_picker_asset(automation, asset_id):
    click(automation, f"[data-testid=reference-asset-{asset_id}]")
    harness.wait_for(
        automation,
        "return !document.querySelector('[data-testid=reference-picker-dialog]')",
        "reference picker close",
    )


def assert_full_reference_picker(
    automation,
    project,
    node_id,
    *,
    tab,
    candidate_id,
    summary,
    rejection,
):
    wait_configuration_idle(automation)
    draft_before = get_draft(automation, node_id)
    references_before = reference_signature(draft_before)
    assets_before = automation.eval(
        f"return (await window.mygo.call("
        f"'Assets.ListProjectAssets',{json.dumps(project)})).length"
    )
    tasks_before = project_task_ids(automation, project)

    click(automation, "[aria-label=添加参考素材]")
    harness.wait_for(
        automation,
        "return !!document.querySelector('[data-testid=reference-picker-dialog]')",
        "full reference picker opens",
    )
    click(automation, f"[data-testid=reference-tab-{tab}]")
    harness.wait_for(
        automation,
        f"return !!document.querySelector('[data-testid=reference-asset-{candidate_id}]')",
        "full reference picker candidate",
    )
    blocked = automation.eval(
        f"""
        const context=document.querySelector('[data-testid=reference-picker-context]');
        const card=document.querySelector(
          '[data-testid=reference-asset-{candidate_id}]'
        );
        if(!context||!card)throw new Error('missing full reference facts');
        card.focus();
        const describedBy=card.getAttribute('aria-describedby');
        const reason=describedBy
          ? document.getElementById(describedBy)?.textContent?.trim() ?? ''
          : '';
        card.click();
        return {{
          summary:document.querySelector('[data-testid=reference-role-summary]')
            ?.textContent?.trim() ?? '',
          context:context.textContent ?? '',
          disabled:card.getAttribute('aria-disabled'),
          focused:document.activeElement===card,
          reason,
        }}
        """
    )
    assert blocked["summary"] == summary, blocked
    assert summary in blocked["context"], blocked
    assert blocked["disabled"] == "true", blocked
    assert blocked["focused"], blocked
    assert rejection in blocked["reason"], blocked

    time.sleep(0.3)
    assert automation.eval(
        "return !!document.querySelector('[data-testid=reference-picker-dialog]')"
    ), "blocked reference closed the picker"
    assert reference_signature(get_draft(automation, node_id)) == references_before, (
        "blocked reference changed the draft"
    )
    assert automation.eval(
        f"return (await window.mygo.call("
        f"'Assets.ListProjectAssets',{json.dumps(project)})).length"
    ) == assets_before, "blocked reference created an asset"
    assert project_task_ids(automation, project) == tasks_before, (
        "blocked reference submitted a task"
    )
    press_escape(automation, "[data-testid=reference-picker-dialog]")
    harness.wait_for(
        automation,
        "return !document.querySelector('[data-testid=reference-picker-dialog]')",
        "full reference picker close",
    )


def press_escape(automation, selector):
    automation.eval(
        f"""
        const target=document.querySelector({json.dumps(selector)});
        if(!target)throw new Error('missing escape target '+{json.dumps(selector)});
        target.dispatchEvent(new KeyboardEvent('keydown',{{
          key:'Escape',bubbles:true,cancelable:true,
        }}));
        return true
        """
    )


def drag_slot(automation, source, target):
    drop_ready = automation.eval(
        f"""
        const source=document.querySelector('[data-testid=reference-slot-{source}]');
        const target=document.querySelector('[data-testid=reference-slot-{target}]');
        if(!source||!target)throw new Error('missing slots');
        // 连续拖拽时，上一轮的过渡动画仍可能影响槽位坐标
        const slotsSettled=()=>[source,target].every(slot=>getComputedStyle(slot).transform==='none');
        const settleDeadline=performance.now()+2000;
        while(!slotsSettled() && performance.now()<settleDeadline){{
          await new Promise(resolve=>requestAnimationFrame(resolve));
        }}
        if(!slotsSettled())throw new Error('slot positions did not settle before drag');
        const s=source.getBoundingClientRect(),t=target.getBoundingClientRect();
        const sx=s.left+s.width/2,sy=s.top+s.height/2,tx=t.left+t.width/2,ty=t.top+t.height/2;
        const base={{bubbles:true,cancelable:true,pointerId:19,pointerType:'mouse',isPrimary:true}};
        source.dispatchEvent(new PointerEvent('pointerdown',{{...base,button:0,buttons:1,clientX:sx,clientY:sy}}));
        for(let step=1;step<=8;step++){{
          document.dispatchEvent(new PointerEvent('pointermove',{{
            ...base,buttons:1,
            clientX:sx+(tx-sx)*step/8,
            clientY:sy+(ty-sy)*step/8,
          }}));
          await new Promise(resolve=>requestAnimationFrame(resolve));
          await new Promise(resolve=>setTimeout(resolve,16));
        }}
        // 拖拽预览到达目标时，dnd-kit 可能尚未更新排序投影
        const atTarget=()=>{{
          const offset=new DOMMatrixReadOnly(source.style.transform || 'none').m41;
          return Math.abs(offset-(tx-sx))<1 &&
            !!document.querySelector('.reference-slot-drag-overlay');
        }};
        const deadline=performance.now()+2000;
        while(!atTarget() && performance.now()<deadline){{
          await new Promise(resolve=>requestAnimationFrame(resolve));
        }}
        const ready=atTarget();
        document.dispatchEvent(new PointerEvent(ready?'pointerup':'pointercancel',{{
          ...base,button:0,buttons:0,clientX:tx,clientY:ty,
        }}));
        return ready
        """
    )
    assert drop_ready, f"slot {source} did not reach slot {target} in the sort preview"


def keyboard_reorder_slot(automation, slot):
    automation.eval(
        f"""
        const item=document.querySelector('[data-testid=reference-slot-{slot}]');
        if(!item)throw new Error('missing slot keyboard target');
        item.focus();
        const press=async(code)=>{{
          item.dispatchEvent(new KeyboardEvent('keydown',{{
            code,key:code,bubbles:true,cancelable:true,
          }}));
          await new Promise(resolve=>setTimeout(resolve,40));
        }};
        await press('Space');
        await press('ArrowRight');
        await press('Space');
        return true
        """
    )


def assert_configuration_shell(automation):
    shell = automation.eval(
        """
        const dock=document.querySelector('[data-testid=node-configuration-dock]');
        return {
          text:dock?.textContent ?? '',
          close:!!dock?.querySelector('[aria-label=关闭生成配置]'),
        }
        """
    )
    assert "已保存" not in shell["text"], shell
    assert "正在保存" not in shell["text"], shell
    assert shell["close"] is False, shell


def assert_quota(automation, labels):
    chips = automation.eval(
        """
        return [...document.querySelectorAll(
          '.configuration-quota .quota-chip'
        )].map(chip=>({
          label:chip.getAttribute('aria-label')??'',
          svg:!!chip.querySelector('svg'),
          text:chip.textContent.trim(),
          numericSpans:[...chip.querySelectorAll('span')].length,
        }))
        """
    )
    assert len(chips) == len(labels), chips
    for chip, label in zip(chips, labels):
        assert chip["svg"], chip
        assert label in chip["label"], chip
        assert re.fullmatch(r"\d+/\d+", chip["text"]), chip
        assert chip["numericSpans"] == 1, chip


def independent_assets(draft):
    return [
        slot["asset_id"]
        for slot in draft["references"]
        if slot["kind"] == "independent_asset"
    ]


def verify_provider_manager_and_discovery(automation, stub):
    verify_provider_form_layout(automation)
    verify_narrow_provider_form_layout(automation)
    long_name = "跨区域低延迟文本服务商长名称验收节点"
    manual_model = (
        "manual-e2e-model-with-a-deliberately-long-identifier-for-footer"
    )
    provider = create_provider_ui(
        automation,
        long_name,
        track="text",
        protocol="openai_chat",
        base_url=stub.base_url,
        api_key="stub-api-key",
        manual_models=[manual_model],
    )
    assert provider["track"] == "text", provider

    click(automation, "[data-testid=provider-ping-button]")
    harness.wait_for(
        automation,
        "return document.querySelector('.provider-feedback')"
        ".textContent.includes('连通性测试成功')",
        "text provider ping",
    )
    click(automation, "[data-testid=provider-discover-models]")
    harness.wait_for(
        automation,
        "return [...document.querySelectorAll('.provider-model-list')]"
        ".some(list=>list.textContent.includes('remote-e2e-model'))",
        "discovered text models",
    )
    assert manual_model in automation.eval(
        "return document.querySelector('.provider-model-list').textContent"
    )
    summary = automation.eval(
        "return await window.mygo.call("
        f"'Generation.GetProviderSummary',{json.dumps(provider['id'])})"
    )
    assert manual_model in summary["models"], summary
    assert "remote-e2e-model" in summary["models"], summary

    harness.set_input(
        automation,
        "provider-api-key-input",
        "replacement-key",
    )
    time.sleep(0.15)
    request_count = len(stub.requests)
    click(automation, "[data-testid=provider-ping-button]")
    harness.wait_for(
        automation,
        f"return {len(stub.requests)} > {request_count}",
        "new key ping request",
    )
    harness.wait_for(
        automation,
        "return !document.querySelector("
        "'[data-testid=provider-ping-button]').disabled",
        "new key ping result",
    )
    ping_request = stub.requests[-1]
    assert ping_request["authorization"] == "Bearer replacement-key", (
        ping_request
    )
    click(automation, "[data-testid=provider-edit-shortcut]")
    harness.wait_for(
        automation,
        "return !!document.querySelector("
        "'[data-testid=provider-dirty-dialog][data-open]')",
        "provider reload confirmation",
    )
    click(automation, "[data-testid=provider-dirty-continue]")
    harness.wait_for(
        automation,
        "return !document.querySelector("
        "'[data-testid=provider-dirty-dialog][data-open]')",
        "provider reload continuation",
    )
    assert automation.eval(
        "return document.querySelector("
        "'[data-testid=provider-api-key-input]').value"
    ) == "replacement-key"

    click(automation, "[data-testid=provider-edit-shortcut]")
    harness.wait_for(
        automation,
        "return !!document.querySelector("
        "'[data-testid=provider-dirty-dialog][data-open]')",
        "provider reload confirmation after continuation",
    )
    click(automation, "[data-testid=provider-dirty-discard]")
    harness.wait_for(
        automation,
        "return !document.querySelector("
        "'[data-testid=provider-dirty-dialog][data-open]')",
        "provider saved fields reload",
    )
    assert automation.eval(
        "return document.querySelector("
        "'[data-testid=provider-api-key-input]').value===''"
    ), "discarding provider edits did not restore the saved credential state"

    automation.eval(
        "const details=document.querySelector('.provider-advanced');"
        "details.open=true;return true"
    )
    harness.set_input(
        automation,
        "provider-base-url-input",
        stub.base_url + "/moved",
    )
    target_request_count = len(stub.requests)
    click(automation, "[data-testid=provider-ping-button]")
    harness.wait_for(
        automation,
        f"return {len(stub.requests)} > {target_request_count}",
        "changed target ping request",
    )
    harness.wait_for(
        automation,
        "return !document.querySelector("
        "'[data-testid=provider-ping-button]').disabled && "
        "document.querySelector('.provider-feedback')"
        ".textContent.includes('连通性测试成功')",
        "changed target ping result",
    )
    target_request = stub.requests[-1]
    assert target_request["path"] == "/moved/models", target_request
    assert target_request["authorization"] == "Bearer stub-api-key", (
        target_request
    )
    click(automation, "[data-testid=provider-save-button]")
    harness.wait_for(
        automation,
        f"return (await window.mygo.call('Generation.GetProviderSummary',"
        f"{json.dumps(provider['id'])})).base_url"
        f"==={json.dumps(stub.base_url + '/moved')}",
        "changed target save",
    )

    temporary = create_provider_ui(
        automation,
        "待删除服务商",
        track="text",
        protocol="openai_chat",
        base_url=stub.base_url,
        api_key="temporary-key",
        manual_models=["temporary-model"],
    )
    click(automation, f"[data-testid=provider-item-{temporary['id']}]")
    delete_default = delete_button_style(automation)
    assert "is-confirming" not in delete_default["className"]
    click(automation, "[data-testid=provider-delete-button]")
    harness.wait_for(
        automation,
        "return document.querySelector("
        "'[data-testid=provider-delete-button]').textContent"
        ".includes('确认删除')",
        "provider delete confirmation",
    )
    harness.wait_for(
        automation,
        "return document.querySelector("
        "'[data-testid=provider-delete-button]')"
        ".classList.contains('is-confirming')",
        "provider delete confirmation state",
    )
    harness.wait_for(
        automation,
        "const button=document.querySelector("
        "'[data-testid=provider-delete-button]');"
        "if(!button)return false;"
        "const style=getComputedStyle(button);"
        "const channels=value=>"
        "value.match(/\\d+(?:\\.\\d+)?/g).slice(0,3).map(Number);"
        "const luminance=value=>{"
        "const linear=channels(value).map(channel=>{"
        "const normalized=channel/255;"
        "return normalized<=0.04045"
        "?normalized/12.92"
        ":((normalized+0.055)/1.055)**2.4;"
        "});"
        "return 0.2126*linear[0]+0.7152*linear[1]+0.0722*linear[2];"
        "};"
        "const background=style.backgroundColor;"
        "const foreground=style.color;"
        "const [red,green,blue]=channels(background);"
        "const lighter=Math.max("
        "luminance(foreground),luminance(background));"
        "const darker=Math.min("
        "luminance(foreground),luminance(background));"
        "return red>green*2&&red>blue*2&&"
        "(lighter+0.05)/(darker+0.05)>=4.5",
        "provider delete confirmation colors",
    )
    delete_confirm = delete_button_style(automation)
    assert "is-confirming" in delete_confirm["className"], delete_confirm
    assert (
        delete_confirm["background"] != delete_default["background"]
    ), (delete_default, delete_confirm)
    red, green, blue = rgb_channels(delete_confirm["background"])
    assert red > green * 2 and red > blue * 2, delete_confirm
    assert (
        contrast_ratio(
            delete_confirm["color"],
            delete_confirm["background"],
        )
        >= 4.5
    ), delete_confirm
    click(automation, "[data-testid=provider-delete-button]")
    harness.wait_for(
        automation,
        "return !(await window.mygo.call('Generation.ListProviders'))"
        f".some(provider=>provider.id==={json.dumps(temporary['id'])})",
        "provider delete",
    )
    close_provider_manager(automation)
    long_media_provider = create_provider_ui(
        automation,
        LONG_MEDIA_PROVIDER_NAME,
        track="media",
        api_key="long-media-name-key",
    )
    close_provider_manager(automation)
    return {
        "provider": automation.eval(
            "return await window.mygo.call("
            f"'Generation.GetProviderSummary',{json.dumps(provider['id'])})"
        ),
        "manual_model": manual_model,
        "long_media_provider_id": long_media_provider["id"],
    }


def verify_voice_options(automation, stub):
    provider = create_provider_ui(
        automation,
        "本地音色服务商",
        track="media",
        base_url=stub.base_url,
        api_key="voice-key",
    )
    close_provider_manager(automation)
    audio = add_node(automation, "audio")
    open_config(automation, audio)
    choose_model(automation, provider["id"], "speech-2.8-turbo")
    click(automation, "[data-testid=configuration-dynamic-voice_id]")
    harness.wait_for(
        automation,
        "return !!document.querySelector("
        "'[data-testid=dynamic-option-popover]')",
        "voice options popover",
    )
    click(automation, "[data-testid=refresh-options-button]")
    harness.wait_for(
        automation,
        "return [...document.querySelectorAll("
        "'.configuration-dynamic-options [role=option]')]"
        ".some(option=>option.textContent.includes('Alice Stub Voice'))",
        "remote voice options",
    )
    harness.wait_for(
        automation,
        "const status=document.querySelector("
        "'.configuration-dynamic-status');"
        "return !!status && status.getAttribute('role')==='status' && "
        "status.getAttribute('aria-live')==='polite' && "
        "status.textContent.includes('个可用音色')",
        "voice status count",
    )
    assert stub.voice_refreshes >= 1
    automation.eval(
        """
        const input=document.querySelector('[aria-label=搜索音色]');
        Object.getOwnPropertyDescriptor(
          HTMLInputElement.prototype,'value'
        ).set.call(input,'Alice');
        input.dispatchEvent(new Event('input',{bubbles:true}));
        return true
        """
    )
    harness.wait_for(
        automation,
        "const options=[...document.querySelectorAll("
        "'.configuration-dynamic-options [role=option]')];"
        "const status=document.querySelector("
        "'.configuration-dynamic-status');"
        "return options.length>0 && "
        "options.every(option=>option.textContent.includes('Alice')) && "
        "status.textContent.includes('个匹配音色')",
        "voice search",
    )
    press_escape(automation, "[aria-label=搜索音色]")
    harness.wait_for(
        automation,
        "return !document.querySelector("
        "'[data-testid=dynamic-option-popover]') && "
        "document.activeElement?.dataset.testid==="
        "'configuration-dynamic-voice_id'",
        "voice escape focus return",
    )
    click(automation, "[data-testid=configuration-dynamic-voice_id]")
    harness.wait_for(
        automation,
        "return document.activeElement?.getAttribute('aria-label')"
        "==='搜索音色'",
        "voice popup reopen focus",
    )
    automation.eval(
        """
        const input=document.querySelector('[aria-label=搜索音色]');
        Object.getOwnPropertyDescriptor(
          HTMLInputElement.prototype,'value'
        ).set.call(input,'Alice');
        input.dispatchEvent(new Event('input',{bubbles:true}));
        return true
        """
    )
    harness.wait_for(
        automation,
        "const options=[...document.querySelectorAll("
        "'.configuration-dynamic-options [role=option]')];"
        "return options.length>0 && "
        "options.every(option=>option.textContent.includes('Alice'))",
        "voice keyboard filter",
    )
    automation.eval(
        """
        const input=document.querySelector('[aria-label=搜索音色]');
        input.dispatchEvent(new KeyboardEvent('keydown',{
          bubbles:true,cancelable:true,key:'ArrowDown',
        }));
        return true
        """
    )
    harness.wait_for(
        automation,
        "return !!document.querySelector('[aria-label=搜索音色]')"
        ".getAttribute('aria-activedescendant')",
        "voice keyboard highlight",
    )
    automation.eval(
        """
        document.querySelector('[aria-label=搜索音色]').dispatchEvent(
          new KeyboardEvent('keydown',{
            bubbles:true,cancelable:true,key:'Enter',
          })
        );
        return true
        """
    )
    wait_draft(
        automation,
        audio,
        lambda value: "value['params']['voice_id']=='stub-voice-alice'",
        "voice selection",
    )
    harness.wait_for(
        automation,
        "return !document.querySelector("
        "'[data-testid=dynamic-option-popover]') && "
        "document.activeElement?.dataset.testid==="
        "'configuration-dynamic-voice_id'",
        "voice selection focus return",
    )
    second_provider = create_provider_ui(
        automation,
        "本地音色服务商 B",
        track="media",
        base_url=stub.base_url,
        api_key="voice-key",
    )
    close_provider_manager(automation)
    close_config(automation)
    open_config(automation, audio)
    choose_model(
        automation,
        second_provider["id"],
        "speech-2.8-turbo",
    )
    wait_draft(
        automation,
        audio,
        lambda value: "value['provider_id']=="
        + json.dumps(second_provider["id"])
        + " && value['model_id']=='speech-2.8-turbo'",
        "second voice provider selection",
    )
    second_voice_default = automation.eval(
        "const models=await window.mygo.call('Generation.ListModels','audio');"
        "const model=models.find(value=>"
        f"value.provider_id==={json.dumps(second_provider['id'])}&&"
        "value.id==='speech-2.8-turbo');"
        "return model.parameters.find(parameter=>"
        "parameter.key==='voice_id').default"
    )
    second_voice_draft = get_draft(automation, audio)
    assert (
        second_voice_draft["params"]["voice_id"] == second_voice_default
    ), second_voice_draft
    assert (
        second_voice_draft["param_stash"][
            f"{provider['id']}|speech-2.8-turbo"
        ]["voice_id"]
        == "stub-voice-alice"
    ), second_voice_draft
    choose_model(automation, provider["id"], "speech-2.8-turbo")
    wait_draft(
        automation,
        audio,
        lambda value: "value['provider_id']=="
        + json.dumps(provider["id"])
        + " && value['model_id']=='speech-2.8-turbo' && "
        "value['params']['voice_id']=='stub-voice-alice'",
        "voice provider restore",
    )
    stub.shutdown()
    stub.server_close()
    click(automation, "[data-testid=configuration-dynamic-voice_id]")
    click(automation, "[data-testid=refresh-options-button]")
    harness.wait_for(
        automation,
        "return document.querySelector('.configuration-option-note')"
        ".textContent.includes('已使用缓存音色')",
        "voice cache fallback",
    )
    press_escape(automation, "[aria-label=搜索音色]")
    harness.wait_for(
        automation,
        "return !document.querySelector("
        "'[data-testid=dynamic-option-popover]')",
        "voice popover close before footer viewport check",
    )
    verify_more_popover_short_viewport(automation)
    close_config(automation)


def verify_async_draft_timing_baselines(automation):
    node = add_node(automation, "video")
    open_config(automation, node)
    baseline_prompt = "异步草稿基准"
    pre_switch_append = "切换前"
    first_append = "追加一"
    second_append = "追加二"
    target_mode = "全能参考"
    set_prompt(automation, baseline_prompt)
    wait_draft(
        automation,
        node,
        lambda value: f"value['prompt']==={json.dumps(baseline_prompt)}",
        "async draft baseline prompt",
    )
    time.sleep(0.62)
    append_prompt_text(automation, pre_switch_append)
    pre_switch_prompt = baseline_prompt + pre_switch_append
    wait_draft(
        automation,
        node,
        lambda value: f"value['prompt']==={json.dumps(pre_switch_prompt)}",
        "async draft pre-switch prompt",
    )
    wait_configuration_idle(automation)
    time.sleep(0.62)

    key = "__ticket06AsyncSaveHold"
    attempts_before_hold = save_attempts(automation)
    install_mygo_interceptor(automation, key, "Nodes.SaveNodeDraft")
    try:
        switch_modes_immediately(
            automation,
            "首帧图生视频",
            target_mode,
        )
        append_prompt_text(automation, first_append)
        harness.wait_for(
            automation,
            f"return window[{json.dumps(key)}].held.length===1",
            "first async draft save held",
        )
        harness.wait_for(
            automation,
            "return document.querySelector("
            "'.configuration-mode-tabs button.is-active')"
            f"?.textContent.trim()==={json.dumps(target_mode)}",
            "rapid input mode target",
        )
        assert save_attempts(automation) == attempts_before_hold + 1

        time.sleep(0.62)
        append_prompt_text(automation, second_append)
        released = release_mygo_interceptor(automation, key)
        assert released["released"] == 1, released
    finally:
        release_mygo_interceptor(automation, key)

    after_first_prompt = pre_switch_prompt + first_append
    latest_prompt = after_first_prompt + second_append
    harness.wait_for(
        automation,
        "return document.querySelector("
        "'[data-testid=node-configuration-dock]').dataset.draftPending==='0'",
        "async draft target pending",
    )
    wait_configuration_idle(automation)
    wait_draft(
        automation,
        node,
        lambda value: "value['input_mode']=='omni-reference' && "
        f"value['prompt']==={json.dumps(latest_prompt)}",
        "async draft target save",
    )
    assert active_mode_label(automation) == target_mode

    press_prompt_key(automation, "z")
    wait_draft(
        automation,
        node,
        lambda value: f"value['prompt']==={json.dumps(after_first_prompt)}",
        "async draft first mode undo",
    )
    press_prompt_key(automation, "z")
    wait_draft(
        automation,
        node,
        lambda value: f"value['prompt']==={json.dumps(pre_switch_prompt)}",
        "async draft second mode undo",
    )
    press_prompt_key(automation, "z")
    wait_draft(
        automation,
        node,
        lambda value: f"value['prompt']==={json.dumps(baseline_prompt)}",
        "async draft cross-mode pre-switch undo",
    )
    assert active_mode_label(automation) == target_mode
    press_prompt_key(automation, "y")
    wait_draft(
        automation,
        node,
        lambda value: f"value['prompt']==={json.dumps(pre_switch_prompt)}",
        "async draft first mode redo",
    )
    press_prompt_key(automation, "z", shift=True)
    wait_draft(
        automation,
        node,
        lambda value: f"value['prompt']==={json.dumps(after_first_prompt)}",
        "async draft shift ctrl z first",
    )
    press_prompt_key(automation, "z", shift=True)
    wait_draft(
        automation,
        node,
        lambda value: f"value['prompt']==={json.dumps(latest_prompt)}",
        "async draft shift ctrl z second",
    )
    assert active_mode_label(automation) == target_mode

    plan_key = "__ticket06AsyncPlanHold"
    plan_append = "推演期间追加"
    attempts_before_plan = save_attempts(automation)
    install_mygo_interceptor(automation, plan_key, "Nodes.PlanNodeDraftEdit")
    try:
        switch_modes_immediately(
            automation,
            "首帧图生视频",
            target_mode,
        )
        harness.wait_for(
            automation,
            f"return window[{json.dumps(plan_key)}].held.length===1",
            "first async draft plan held",
        )
        assert automation.eval(
            f"return window[{json.dumps(plan_key)}].calls"
            ".filter(name=>name==='Nodes.PlanNodeDraftEdit').length"
        ) == 1
        assert save_attempts(automation) == attempts_before_plan
        time.sleep(0.62)
        append_prompt_text(automation, plan_append)
        released = release_mygo_interceptor(automation, plan_key)
        assert released["released"] == 1, released
    finally:
        release_mygo_interceptor(automation, plan_key)

    planned_prompt = latest_prompt + plan_append
    wait_configuration_idle(automation)
    wait_draft(
        automation,
        node,
        lambda value: "value['input_mode']=='omni-reference' && "
        f"value['prompt']==={json.dumps(planned_prompt)}",
        "async plan prompt rebase save",
    )
    press_prompt_key(automation, "z")
    wait_draft(
        automation,
        node,
        lambda value: f"value['prompt']==={json.dumps(latest_prompt)}",
        "async plan undo preserves prompt history",
    )
    assert active_mode_label(automation) == target_mode

    model_key = "__ticket06AsyncModelPlanHold"
    cross_model_append = "跨模型追加"
    before_model_draft = get_draft(automation, node)
    before_model_references = reference_signature(before_model_draft)
    old_duration = before_model_draft["params"]["duration"]
    old_stash_key = (
        f"{before_model_draft['provider_id']}|"
        f"{before_model_draft['model_id']}"
    )
    wait_configuration_idle(automation)
    install_mygo_interceptor(
        automation,
        model_key,
        "Nodes.PlanNodeDraftEdit",
    )
    try:
        click(automation, "[data-testid=configuration-model-trigger]")
        harness.wait_for(
            automation,
            "return [...document.querySelectorAll('[role=option]')]"
            ".some(value=>value.textContent.trim().startsWith('MiniMax-Hailuo-02'))",
            "async model option ready",
        )
        automation.eval(
            """
            const option=[...document.querySelectorAll('[role=option]')]
              .find(value=>value.textContent.trim().startsWith('MiniMax-Hailuo-02'));
            if(!option)throw new Error('missing MiniMax-Hailuo-02 option');
            option.click();
            return true
            """
        )
        harness.wait_for(
            automation,
            f"return window[{json.dumps(model_key)}].held.length===1",
            "model switch plan held",
        )
        assert automation.eval(
            f"return window[{json.dumps(model_key)}].calls"
            ".filter(name=>name==='Nodes.PlanNodeDraftEdit').length"
        ) == 1
        time.sleep(0.62)
        append_prompt_text(automation, cross_model_append)
        select_option(automation, "[aria-label=时长]", "10 秒")
        assert automation.eval(
            f"return window[{json.dumps(model_key)}].held.length===1"
        )
        released = release_mygo_interceptor(automation, model_key)
        assert released["released"] == 1, released
        assert released["calls"].count("Nodes.PlanNodeDraftEdit") == 1, released
        assert (
            released["heldCalls"][0]["args"][1]["operation"]
            == "switch_model"
        ), released
    finally:
        release_mygo_interceptor(automation, model_key)

    cross_model_prompt = latest_prompt + cross_model_append
    wait_configuration_idle(automation)
    wait_draft(
        automation,
        node,
        lambda value: "value['model_id']=='MiniMax-Hailuo-02' && "
        f"value['prompt']==={json.dumps(cross_model_prompt)} && "
        "value['params']['duration']=='6' && "
        f"value['param_stash'][{json.dumps(old_stash_key)}]['duration']=="
        f"{json.dumps(old_duration)}",
        "async model target save",
    )
    assert (
        reference_signature(get_draft(automation, node))
        == before_model_references
    )
    press_prompt_key(automation, "z")
    wait_draft(
        automation,
        node,
        lambda value: "value['model_id']=='MiniMax-Hailuo-02' && "
        f"value['prompt']==={json.dumps(latest_prompt)}",
        "async cross model undo",
    )
    press_prompt_key(automation, "y")
    wait_draft(
        automation,
        node,
        lambda value: "value['model_id']=='MiniMax-Hailuo-02' && "
        f"value['prompt']==={json.dumps(cross_model_prompt)}",
        "async cross model redo",
    )

    close_config(automation)
    previous.node_context(automation, node, "node-context-delete")
    harness.wait_for(
        automation,
        f"return !document.querySelector('[data-id=\"{node}\"]')",
        "async draft node cleanup",
    )


def verify_save_gates(automation, pid, project, image_asset, replacement):
    gate = add_node(automation, "video")
    open_config(automation, gate)
    click_text(automation, ".configuration-mode-tabs button", "全能参考")
    wait_draft(
        automation,
        gate,
        lambda value: "value['input_mode']=='omni-reference'",
        "gate omni mode",
    )
    open_reference_picker(automation)
    click(automation, "[data-testid=reference-tab-project]")
    harness.wait_for(
        automation,
        f"return !!document.querySelector("
        f"'[data-testid=reference-asset-{image_asset}]')",
        "gate project asset",
    )
    choose_picker_asset(automation, image_asset)
    wait_draft(
        automation,
        gate,
        lambda value: "value['references'].length==1",
        "gate baseline reference",
    )
    wait_configuration_idle(automation)
    baseline = get_draft(automation, gate)

    set_save_failure(pid, True)
    set_prompt(automation, "失败暂停期间的初始提示词")
    wait_save_failure(automation)
    calls_after_failure = save_attempts(automation)

    select_option(automation, "[aria-label=时长]", "10 秒")
    click_text(automation, ".configuration-mode-tabs button", "首尾帧图生视频")
    harness.wait_for(
        automation,
        "return document.querySelector("
        "'.configuration-mode-tabs button.is-active')"
        "?.textContent.trim()==='首尾帧图生视频' && "
        "document.querySelector('[aria-label=时长]')"
        "?.textContent.includes('10 秒')",
        "paused input mode change",
    )
    open_reference_picker(automation)
    click(automation, "[data-testid=reference-tab-project]")
    harness.wait_for(
        automation,
        f"return !!document.querySelector("
        f"'[data-testid=reference-asset-{image_asset}]')",
        "gate pending asset",
    )
    choose_picker_asset(automation, image_asset)
    harness.wait_for(
        automation,
        "return document.querySelectorAll('[data-slot-asset]').length===2",
        "gate pending reference",
    )
    merged_prompt = "失败暂停后合并的提示词"
    set_prompt(automation, merged_prompt)
    assert save_attempts(automation) == calls_after_failure, (
        "a paused save failure kept dispatching background saves"
    )

    retry_plan_key = "__ticket06RetryPlanHold"
    install_mygo_interceptor(
        automation,
        retry_plan_key,
        "Nodes.PlanNodeDraftEdit",
    )
    try:
        click_text(automation, ".configuration-mode-tabs button", "首尾帧图生视频")
        harness.wait_for(
            automation,
            f"return window[{json.dumps(retry_plan_key)}].held.length===1",
            "paused retry plan held",
        )
        set_save_failure(pid, False)
        click(automation, "[data-testid=retry-draft-save]")
        time.sleep(0.2)
        assert save_attempts(automation) == calls_after_failure, (
            "retry dispatched save before in-flight draft plan settled"
        )
        released = release_mygo_interceptor(automation, retry_plan_key)
        assert released["released"] == 1, released
    finally:
        set_save_failure(pid, False)
        release_mygo_interceptor(automation, retry_plan_key)

    harness.wait_for(
        automation,
        "return !document.querySelector('.canvas-error')",
        "draft save retry",
    )
    wait_draft(
        automation,
        gate,
        lambda value: "value['input_mode']=='first-last-frame' && "
        "value['params']['duration']=='10' && "
        f"value['prompt']==={json.dumps(merged_prompt)} && "
        "value['references'].length==2 && "
        "value['references'][0]['role']=='first_frame' && "
        "value['references'][1]['role']=='last_frame'",
        "retry persisted merged draft",
    )
    assert save_attempts(automation) == calls_after_failure + 1
    assert int(
        automation.eval(
            "return document.querySelector("
            "'[data-testid=node-configuration-dock]')"
            ".dataset.lastExpectedRevision"
        )
    ) == baseline["revision"]

    attempts_before_gate = save_attempts(automation)
    set_save_failure(pid, True)
    set_prompt(automation, "生成门禁待重试")
    wait_save_failure(automation)
    click(automation, "[aria-label=生成]")
    harness.wait_for(
        automation,
        f"return document.querySelector("
        "'[data-testid=node-configuration-dock]')"
        f".dataset.saveAttempts==='{attempts_before_gate + 2}' && "
        "!document.querySelector('.configuration-notice')",
        "generation blocked by failed save",
    )
    harness.wait_for(
        automation,
        "return document.querySelector('.configuration-feedback')"
        ".textContent.includes('草稿保存失败，无法生成')",
        "generation save gate feedback",
    )
    set_save_failure(pid, False)
    click(automation, "[data-testid=configuration-model-trigger]")
    harness.wait_for(
        automation,
        "return document.activeElement?.getAttribute('aria-label')"
        "==='搜索模型'",
        "task lock model popup open",
    )
    lock_submit_key = "__ticket06LockSubmitHold"
    install_mygo_interceptor(
        automation,
        lock_submit_key,
        "Nodes.SubmitNodeTask",
    )
    try:
        click(automation, "[aria-label=生成]")
        harness.wait_for(
            automation,
            f"return window[{json.dumps(lock_submit_key)}].held.length===1",
            "task lock submit held",
        )
        harness.wait_for(
            automation,
            "const dock=document.querySelector("
            "'[data-testid=node-configuration-dock]');"
            "const trigger=document.querySelector("
            "'[data-testid=configuration-model-trigger]');"
            "return dock?.dataset.readOnly==='true' && "
            "trigger?.disabled===true && "
            "!document.querySelector("
            "'[data-testid=configuration-model-popover]')",
            "task lock closes the model popup",
        )
    finally:
        release_mygo_interceptor(automation, lock_submit_key)
    wait_for_generation_failure(automation, "generation after save retry")
    assert save_attempts(automation) == attempts_before_gate + 3

    wait_configuration_idle(automation)
    conflict_base = get_draft(automation, gate)
    set_save_failure(pid, True)
    set_prompt(automation, "冲突前的本地撤销记录")
    wait_save_failure(automation)
    select_option(automation, "[aria-label=时长]", "5 秒")
    click_text(automation, ".configuration-mode-tabs button", "首帧图生视频")
    harness.wait_for(
        automation,
        "return document.querySelector("
        "'.configuration-mode-tabs button.is-active')"
        "?.textContent.trim()==='首帧图生视频' && "
        "document.querySelector('[aria-label=时长]')"
        "?.textContent.includes('5 秒')",
        "conflict local config edits",
    )
    set_save_failure(pid, False)
    automation.eval(
        f"""
        const draft=await window.mygo.call(
          'Nodes.GetNodeDraft',{json.dumps(gate)}
        );
        draft.prompt='外部桥接推进会话';
        draft.input_mode='omni-reference';
        draft.params.duration='8';
        draft.references=draft.references.map(
          slot=>({{...slot,role:'reference'}})
        );
        draft.expected_revision=draft.revision;
        await window.mygo.call(
          'Nodes.SaveNodeDraft',{json.dumps(gate)},draft
        );
        return true
        """
    )
    click(automation, "[data-testid=retry-draft-save]")
    harness.wait_for(
        automation,
        "return document.querySelector('.configuration-notice')"
        ".textContent.includes('草稿版本冲突')",
        "draft conflict notice",
    )
    wait_draft(
        automation,
        gate,
        lambda value: "value['prompt']=='外部桥接推进会话' && "
        "value['input_mode']=='omni-reference' && "
        "value['params']['duration']=='8'",
        "conflict refresh",
    )
    harness.wait_for(
        automation,
        "return document.querySelector("
        "'.configuration-mode-tabs button.is-active')"
        "?.textContent.trim()==='全能参考' && "
        "document.querySelector('[aria-label=时长]')"
        "?.textContent.includes('8 秒')",
        "conflict refresh dock controls",
    )
    harness.wait_for(
        automation,
        "const input=document.querySelector("
        "'.node-configuration .configuration-prompt-input');"
        "const editor=input?.editor;"
        "if(!editor)return false;"
        "const nodeText=node=>node.type==='text'?(node.text??''):"
        "node.type==='hardBreak'?'\\n':(node.content??[]).map(nodeText).join('');"
        "return (editor.getJSON().content??[]).map(nodeText).join('\\n')"
        "==='外部桥接推进会话'",
        "conflict refresh dock prompt",
    )
    assert get_draft(automation, gate)["revision"] > conflict_base["revision"]
    wait_configuration_idle(automation)
    refreshed = get_draft(automation, gate)
    refreshed_attempts = save_attempts(automation)
    automation.eval(
        "const target=document.querySelector("
        "'[data-testid=configuration-model-trigger]');"
        "if(!target)throw new Error('missing non-input dock control');"
        "target.focus();target.dispatchEvent("
        "new KeyboardEvent('keydown',{"
        "key:'z',ctrlKey:true,bubbles:true,cancelable:true}));return true"
    )
    time.sleep(0.35)
    after_undo = get_draft(automation, gate)
    for field in ("prompt", "input_mode", "params", "revision"):
        assert after_undo[field] == refreshed[field], (
            field,
            after_undo[field],
            refreshed[field],
        )
    assert active_mode_label(automation) == "全能参考"
    assert prompt_text(automation) == "外部桥接推进会话"
    assert automation.eval(
        "return document.querySelector('[aria-label=时长]')"
        "?.textContent.includes('8 秒')"
    )
    assert save_attempts(automation) == refreshed_attempts

    before_assets = set(
        asset["id"]
        for asset in automation.eval(
            f"return await window.mygo.call("
            f"'Assets.ListProjectAssets',{json.dumps(project)})"
        )
    )
    previous.install_native_responses(
        automation, {"MediaFiles.ChooseMedia": str(replacement)}
    )
    set_save_failure(pid, True)
    wait_configuration_idle(automation)
    open_reference_picker(automation)
    click(automation, "[data-testid=reference-tab-local]")
    click(automation, ".reference-local-upload")
    harness.wait_for(
        automation,
        f"return (await window.mygo.call("
        f"'Assets.ListProjectAssets',{json.dumps(project)})).length"
        f"=={len(before_assets) + 1}",
        "failed save upload asset",
    )
    wait_save_failure(automation)
    failed_asset = next(
        asset["id"]
        for asset in automation.eval(
            f"return await window.mygo.call("
            f"'Assets.ListProjectAssets',{json.dumps(project)})"
        )
        if asset["id"] not in before_assets
    )
    assert failed_asset in automation.eval(
        "return document.querySelector('.canvas-error').dataset.failedAssets"
    ).split(",")

    press_escape(automation, "[data-testid=node-configuration-dock]")
    harness.wait_for(
        automation,
        "return !document.querySelector("
        "'[data-testid=node-configuration-dock]') && "
        "!!document.querySelector('.canvas-error')",
        "escaped dock keeps save error",
    )
    click(automation, "[data-testid=back-to-projects]")
    time.sleep(0.4)
    assert automation.eval(
        "return !!document.querySelector('[data-testid=workspace]')"
    ), "failed draft did not block returning to projects"
    automation.menu("文件", "退出 Kurobako")
    time.sleep(0.8)
    os.kill(pid, 0)
    assert automation.eval("return 1+1") == 2

    set_save_failure(pid, False)
    click(automation, "[data-testid=retry-draft-save]")
    harness.wait_for(
        automation,
        "return !document.querySelector('.canvas-error')",
        "recovered failed upload",
    )
    wait_draft(
        automation,
        gate,
        lambda value: f"value['references'].some("
        f"slot=>slot['asset_id']==={json.dumps(failed_asset)})",
        "recovered upload persisted",
    )
    automation.eval("await window.kurobakoFlushPending();return true")

    open_config(automation, gate)
    before_discard_assets = set(
        asset["id"]
        for asset in automation.eval(
            f"return await window.mygo.call("
            f"'Assets.ListProjectAssets',{json.dumps(project)})"
        )
    )
    set_save_failure(pid, True)
    set_prompt(automation, "放弃前未保存提示词")
    open_reference_picker(automation)
    click(automation, "[data-testid=reference-tab-local]")
    click(automation, ".reference-local-upload")
    harness.wait_for(
        automation,
        f"return (await window.mygo.call("
        f"'Assets.ListProjectAssets',{json.dumps(project)})).length"
        f"=={len(before_discard_assets) + 1}",
        "discard upload asset",
    )
    wait_save_failure(automation)
    discarded_asset = next(
        asset["id"]
        for asset in automation.eval(
            f"return await window.mygo.call("
            f"'Assets.ListProjectAssets',{json.dumps(project)})"
        )
        if asset["id"] not in before_discard_assets
    )
    click(automation, "[data-testid=discard-draft-save]")
    harness.wait_for(
        automation,
        "return !document.querySelector('.canvas-error')",
        "discard failed draft",
    )
    harness.wait_for(
        automation,
        f"return !(await window.mygo.call("
        f"'Assets.ListProjectAssets',{json.dumps(project)}))"
        f".some(asset=>asset.id==={json.dumps(discarded_asset)})",
        "discarded upload cleanup",
    )
    assert get_draft(automation, gate)["prompt"] == "外部桥接推进会话"
    set_save_failure(pid, False)
    wait_configuration_idle(automation)
    set_save_failure(pid, True)
    set_prompt(automation, "冲突阻断生成")
    wait_save_failure(automation)
    set_save_failure(pid, False)
    automation.eval(
        f"""
        const draft=await window.mygo.call(
          'Nodes.GetNodeDraft',{json.dumps(gate)}
        );
        draft.prompt='';
        draft.expected_revision=draft.revision;
        await window.mygo.call(
          'Nodes.SaveNodeDraft',{json.dumps(gate)},draft
        );
        return true
        """
    )
    click(automation, "[aria-label=生成]")
    harness.wait_for(
        automation,
        "return document.querySelector('.configuration-feedback')"
        ".textContent.includes('草稿版本冲突')",
        "generation conflict feedback",
    )
    assert not automation.eval(
        "return document.querySelector('.configuration-feedback')"
        ".textContent.includes('提交前需要填写提示词')"
    ), "a draft revision conflict proceeded to ValidateNodeDraft"
    assert not automation.eval(
        "return document.querySelector('.configuration-notice')"
        "?.textContent.includes('生成任务执行将在下一阶段接入')"
    )
    wait_draft(
        automation,
        gate,
        lambda value: "value['prompt']==''",
        "generation conflict refresh",
    )
    automation.eval("await window.kurobakoFlushPending();return true")
    close_config(automation)
    clear_save_failure(pid)


def verify_concurrent_upload_quota(automation, project):
    video = add_node(automation, "video")
    open_config(automation, video)
    click_text(automation, ".configuration-mode-tabs button", "首帧图生视频")
    wait_draft(
        automation,
        video,
        lambda value: "value['input_mode']=='first-frame'",
        "concurrent upload mode",
    )
    before_assets = automation.eval(
        f"return (await window.mygo.call("
        f"'Assets.ListProjectAssets',{json.dumps(project)})).length"
    )
    automation.eval(
        """
        window.__e2eOriginalFetch=window.fetch;
        window.__e2eUploadReleases=[];
        window.fetch=async function(...args){
          if(String(args[0]).includes('/upload')){
            await new Promise(resolve=>{
              window.__e2eUploadReleases.push(resolve);
            });
          }
          return window.__e2eOriginalFetch(...args);
        };
        return true
        """
    )
    automation.eval(
        previous.file_event_script(
            "quota-race-one.png", 5, 2, ".configuration-slots"
        )
    )
    harness.wait_for(
        automation,
        "return window.__e2eUploadReleases.length===1",
        "first upload reserved",
    )
    automation.eval(
        previous.file_event_script(
            "quota-race-two.png", 5, 2, ".configuration-slots"
        )
    )
    harness.wait_for(
        automation,
        "return document.querySelector('.configuration-feedback')"
        ".textContent.includes('最多支持 1 个图片参考')",
        "concurrent upload quota rejection",
    )
    assert automation.eval(
        "return window.__e2eUploadReleases.length===1"
    )
    automation.eval(
        "window.__e2eUploadReleases.forEach(resolve=>resolve());"
        "return true"
    )
    harness.wait_for(
        automation,
        f"return (await window.mygo.call("
        f"'Assets.ListProjectAssets',{json.dumps(project)})).length"
        f"=={before_assets + 1}",
        "concurrent upload final asset",
    )
    wait_draft(
        automation,
        video,
        lambda value: "value['references'].length===1",
        "concurrent upload final slot",
    )
    automation.eval(
        "window.fetch=window.__e2eOriginalFetch;"
        "delete window.__e2eOriginalFetch;"
        "delete window.__e2eUploadReleases;return true"
    )
    close_config(automation)


def verify_two_stage_submit_baselines(automation, project):
    text = add_node(automation, "text")
    target = add_node(automation, "video")
    open_config(automation, target)
    click_text(automation, ".configuration-mode-tabs button", "文生视频")
    update_text_node_body(automation, text, " \t\n ")
    harness.wait_for(
        automation,
        f"const text=await window.mygo.call('Nodes.GetNode',"
        f"{json.dumps(text)});"
        "return text.text_body===' \\t\\n ' && "
        "text.current_asset_id!==''",
        "blank text source asset",
    )
    references.connect(automation, text, target)
    wait_draft(
        automation,
        target,
        lambda value: "value['input_mode']=='text-to-video' && "
        "value['references'].length===1 && "
        "value['references'][0]['kind']=='node_reference' && "
        f"value['references'][0]['source_node_id']==={json.dumps(text)} && "
        "value['references'][0]['role']=='reference'",
        "blank text reference",
    )
    wait_configuration_idle(automation)
    tasks_before = project_task_ids(automation, project)

    key = "__ticket06BlankTextSubmitObserve"
    install_mygo_interceptor(automation, key)
    try:
        click(automation, "[aria-label=生成]")
        harness.wait_for(
            automation,
            "const feedback=document.querySelector("
            "'.configuration-feedback');"
            "return feedback?.textContent.includes("
            "'提交前需要填写提示词或提供文本参考') && "
            "!feedback.textContent.includes('尚未包含可用内容')",
            "blank text preflight feedback",
        )
        observed = release_mygo_interceptor(automation, key)
    finally:
        release_mygo_interceptor(automation, key)
    methods = observed["calls"]
    assert "Nodes.ValidateNodeDraft" in methods, observed
    assert "Nodes.SubmitNodeTask" not in methods, observed
    assert project_task_ids(automation, project) == tasks_before

    update_text_node_body(automation, text, "有效正文")
    harness.wait_for(
        automation,
        f"return (await window.mygo.call("
        f"'Nodes.GetNode',{json.dumps(text)})).text_body==='有效正文'",
        "valid text source update",
    )
    tasks_before = project_task_ids(automation, project)
    submit_key = "__ticket06StaleTextSubmitHold"
    install_mygo_interceptor(
        automation,
        submit_key,
        "Nodes.SubmitNodeTask",
    )
    try:
        click(automation, "[aria-label=生成]")
        harness.wait_for(
            automation,
            f"return window[{json.dumps(submit_key)}].held.length===1",
            "stale text submit held",
        )
        update_text_node_body(automation, text, "   ")
        harness.wait_for(
            automation,
            f"return (await window.mygo.call("
            f"'Nodes.GetNode',{json.dumps(text)})).text_body==='   '",
            "stale text source update",
        )
        released = release_mygo_interceptor(automation, submit_key)
        assert released["released"] == 1, released
        harness.wait_for(
            automation,
            "const feedback=document.querySelector("
            "'.configuration-feedback');"
            "return feedback?.getAttribute('role')==='alert' && "
            "feedback.textContent.includes("
            "'提交前需要填写提示词或提供文本参考') && "
            "!feedback.textContent.includes('尚未包含可用内容')",
            "stale text authoritative submit feedback",
        )
    finally:
        release_mygo_interceptor(automation, submit_key)
    assert project_task_ids(automation, project) == tasks_before

    close_config(automation)
    previous.node_context(automation, target, "node-context-delete")
    harness.wait_for(
        automation,
        f"return !document.querySelector('[data-id=\"{target}\"]')",
        "two-stage target cleanup",
    )
    previous.node_context(automation, text, "node-context-delete")
    harness.wait_for(
        automation,
        f"return !document.querySelector('[data-id=\"{text}\"]')",
        "two-stage source cleanup",
    )


def verify_mixed_reference_stability(
    automation,
    project,
    source_asset,
    replacement,
):
    text = add_node(automation, "text")
    target = add_node(automation, "video")
    open_config(automation, target)
    click_text(automation, ".configuration-mode-tabs button", "全能参考")
    wait_draft(
        automation,
        target,
        lambda value: "value['input_mode']=='omni-reference'",
        "mixed omni baseline",
    )
    references.connect(automation, text, target)
    wait_draft(
        automation,
        target,
        lambda value: "value['references'].length===1 && "
        "value['references'][0]['kind']=='node_reference' && "
        f"value['references'][0]['source_node_id']==={json.dumps(text)}",
        "mixed text wire",
    )

    for count in (2, 3):
        open_reference_picker(automation)
        click(automation, "[data-testid=reference-tab-project]")
        harness.wait_for(
            automation,
            f"return !!document.querySelector("
            f"'[data-testid=reference-asset-{source_asset}]')",
            "mixed project asset",
        )
        choose_picker_asset(automation, source_asset)
        wait_draft(
            automation,
            target,
            lambda value, expected=count: (
                f"value['references'].length==={expected}"
            ),
            f"mixed source selection {count}",
        )

    previous.install_native_responses(
        automation,
        {"MediaFiles.ChooseMedia": str(replacement)},
    )
    open_reference_picker(automation)
    click(automation, "[data-testid=reference-tab-local]")
    click(automation, ".reference-local-upload")
    harness.wait_for(
        automation,
        "return !document.querySelector("
        "'[data-testid=reference-picker-dialog]')",
        "mixed replacement picker close",
    )
    wait_draft(
        automation,
        target,
        lambda value: "value['references'].length===4",
        "mixed replacement selection",
    )
    wait_configuration_idle(automation)

    omni = get_draft(automation, target)
    text_asset = get_node(automation, text)["current_asset_id"]
    replacement_asset = next(
        slot["asset_id"]
        for slot in omni["references"]
        if slot["kind"] == "independent_asset"
        and slot["asset_id"] != source_asset
    )
    assert_reference_signature(
        omni,
        [
            ("node_reference", text, text_asset, "reference"),
            ("independent_asset", "", source_asset, "reference"),
            ("independent_asset", "", source_asset, "reference"),
            ("independent_asset", "", replacement_asset, "reference"),
        ],
        "mixed omni references",
    )

    omni_revision = omni["revision"]
    click_text(automation, ".configuration-mode-tabs button", "首尾帧图生视频")
    wait_draft(
        automation,
        target,
        lambda value: "value['input_mode']=='first-last-frame' && "
        "value['revision']>" + str(omni_revision),
        "mixed first last save",
    )
    first_last = get_draft(automation, target)
    assert_reference_signature(
        first_last,
        [
            ("node_reference", text, text_asset, "reference"),
            ("independent_asset", "", source_asset, "first_frame"),
            ("independent_asset", "", source_asset, "last_frame"),
            ("independent_asset", "", replacement_asset, "reference"),
        ],
        "mixed first last references",
    )
    harness.wait_for(
        automation,
        "return document.querySelector("
        "'.configuration-feedback')?.textContent.includes("
        "'类型 image 与用途 reference 不兼容')",
        "mixed first last incompatible feedback",
    )

    drag_slot(automation, 3, 1)
    wait_draft(
        automation,
        target,
        lambda value: "value['input_mode']=='first-last-frame' && "
        f"value['references'][1]['asset_id']==={json.dumps(replacement_asset)} && "
        "value['references'][1]['role']=='first_frame' && "
        f"value['references'][2]['asset_id']==={json.dumps(source_asset)} && "
        "value['references'][2]['role']=='last_frame' && "
        f"value['references'][3]['asset_id']==={json.dumps(source_asset)} && "
        "value['references'][3]['role']=='reference'",
        "mixed replacement first reorder",
    )
    drag_slot(automation, 2, 1)
    wait_draft(
        automation,
        target,
        lambda value: "value['input_mode']=='first-last-frame' && "
        f"value['references'][1]['asset_id']==={json.dumps(source_asset)} && "
        "value['references'][1]['role']=='first_frame' && "
        f"value['references'][2]['asset_id']==={json.dumps(replacement_asset)} && "
        "value['references'][2]['role']=='last_frame' && "
        f"value['references'][3]['asset_id']==={json.dumps(source_asset)} && "
        "value['references'][3]['role']=='reference'",
        "mixed interleaved duplicate reorder",
    )
    reordered = get_draft(automation, target)
    assert_reference_signature(
        reordered,
        [
            ("node_reference", text, text_asset, "reference"),
            ("independent_asset", "", source_asset, "first_frame"),
            ("independent_asset", "", replacement_asset, "last_frame"),
            ("independent_asset", "", source_asset, "reference"),
        ],
        "mixed interleaved duplicate references",
    )

    click(automation, "[aria-label='移除参考素材 1']")
    wait_draft(
        automation,
        target,
        lambda value: "value['input_mode']=='first-last-frame' && "
        "value['references'].length===3 && "
        f"value['references'][1]['asset_id']==={json.dumps(replacement_asset)} && "
        "value['references'][1]['role']=='first_frame' && "
        f"value['references'][2]['asset_id']==={json.dumps(source_asset)} && "
        "value['references'][2]['role']=='last_frame'",
        "mixed duplicate source removal",
    )
    remaining = get_draft(automation, target)
    assert_reference_signature(
        remaining,
        [
            ("node_reference", text, text_asset, "reference"),
            ("independent_asset", "", replacement_asset, "first_frame"),
            ("independent_asset", "", source_asset, "last_frame"),
        ],
        "mixed remaining references",
    )
    assert sum(
        slot["asset_id"] == source_asset
        for slot in remaining["references"]
    ) == 1

    close_config(automation)
    previous.node_context(automation, target, "node-context-delete")
    harness.wait_for(
        automation,
        f"return !document.querySelector('[data-id=\"{target}\"]')",
        "mixed target cleanup",
    )
    previous.node_context(automation, text, "node-context-delete")
    harness.wait_for(
        automation,
        f"return !document.querySelector('[data-id=\"{text}\"]')",
        "mixed text cleanup",
    )


def verify_rejected_upload_cleanup(automation, project):
    node = add_node(automation, "video")
    open_config(automation, node)
    click_text(automation, ".configuration-mode-tabs button", "首帧图生视频")
    wait_draft(
        automation,
        node,
        lambda value: "value['input_mode']=='first-frame'",
        "upload cleanup first frame",
    )
    wait_configuration_idle(automation)
    references_before = len(get_draft(automation, node)["references"])

    key = "__ticket06RejectedUpload"
    automation.eval(
        f"""
        const original=window.fetch.bind(window);
        window[{json.dumps(key)}]={{
          original,
          releases:[],
          assets:[],
        }};
        window.fetch=async function(...args){{
          if(String(args[0]).includes('/upload')){{
            const state=window[{json.dumps(key)}];
            await new Promise(resolve=>state.releases.push(resolve));
            const response=await state.original(...args);
            response.clone().json().then(
              asset=>state.assets.push(asset)
            ).catch(()=>{{}});
            return response;
          }}
          return window[{json.dumps(key)}].original(...args);
        }};
        return true
        """
    )
    try:
        automation.eval(
            previous.file_event_script(
                "rejected-after-mode-switch.png",
                5,
                2,
                ".configuration-slots",
            )
        )
        harness.wait_for(
            automation,
            f"return window[{json.dumps(key)}].releases.length===1",
            "browser upload held",
        )
        click_text(automation, ".configuration-mode-tabs button", "文生视频")
        wait_draft(
            automation,
            node,
            lambda value: "value['input_mode']=='text-to-video'",
            "upload cleanup text mode",
        )
        automation.eval(
            f"window[{json.dumps(key)}].releases"
            ".splice(0).forEach(release=>release());"
            "return true"
        )
        harness.wait_for(
            automation,
            f"return window[{json.dumps(key)}].assets.length===1",
            "browser upload response",
        )
        uploaded_asset = automation.eval(
            f"return window[{json.dumps(key)}].assets[0]"
        )
        harness.wait_for(
            automation,
            "const feedback=document.querySelector("
            "'.configuration-feedback');"
            "return feedback?.getAttribute('role')==='alert' && "
            "feedback.textContent.includes("
            "'当前输入模式不接受该媒体类型')",
            "rejected upload feedback",
        )
        harness.wait_for(
            automation,
            f"return !(await window.mygo.call("
            f"'Assets.ListProjectAssets',{json.dumps(project)}))"
            f".some(asset=>asset.id==={json.dumps(uploaded_asset['id'])})",
            "rejected upload asset cleanup",
        )
        assert len(
            get_draft(automation, node)["references"]
        ) == references_before
    finally:
        automation.eval(
            f"""
            const state=window[{json.dumps(key)}];
            if(state){{
              state.releases.splice(0).forEach(release=>release());
              window.fetch=state.original;
              delete window[{json.dumps(key)}];
            }}
            return true
            """
        )

    close_config(automation)
    previous.node_context(automation, node, "node-context-delete")
    harness.wait_for(
        automation,
        f"return !document.querySelector('[data-id=\"{node}\"]')",
        "rejected upload node cleanup",
    )


def verify_empty_reference_draft_visibility(automation):
    source = add_node(automation, "image")
    target = add_node(automation, "video")
    open_config(automation, target)
    before = automation.eval(
        "const workspace=document.querySelector("
        "'[data-testid=workspace]');"
        "return [workspace.dataset.viewportX,"
        "workspace.dataset.viewportY,workspace.dataset.viewportZoom]"
    )
    click_text(automation, ".configuration-mode-tabs button", "全能参考")
    wait_draft(
        automation,
        target,
        lambda value: "value['input_mode']=='omni-reference'",
        "warning camera mode",
    )
    after = automation.eval(
        "const workspace=document.querySelector("
        "'[data-testid=workspace]');"
        "return [workspace.dataset.viewportX,"
        "workspace.dataset.viewportY,workspace.dataset.viewportZoom]"
    )
    assert before == after, (before, after)
    references.connect(automation, source, target)
    harness.wait_for(
        automation,
        f"const draft=await window.mygo.call('Nodes.GetNodeDraft',"
        f"{json.dumps(target)});"
        "return draft.references.length===1 && "
        "draft.references[0].role==='reference' && "
        f"draft.references[0].source_node_id==={json.dumps(source)}",
        "empty reference draft slot",
    )
    harness.wait_for(
        automation,
        "const slot=document.querySelector('[data-testid=reference-slot-1]');"
        "return document.querySelectorAll('.reference-slot').length===1 && "
        "slot?.dataset.slotAsset===''",
        "empty reference rendered slot",
    )
    assert not automation.eval(
        "return document.querySelector('.configuration-feedback')"
        "?.textContent.includes('尚未包含可用内容')"
    )
    close_config(automation)


def verify_empty_reference_submit_gate(automation):
    source = add_node(automation, "image")
    target = add_node(automation, "video")
    text_point = references.blank_point(automation)
    text = add_node_at(
        automation,
        "text",
        text_point["clientX"],
        text_point["clientY"],
    )
    update_text_node_body(automation, text, "有效文本引用")
    open_config(automation, target)
    click_text(automation, ".configuration-mode-tabs button", "首帧图生视频")
    wait_draft(
        automation,
        target,
        lambda value: "value['input_mode']=='first-frame'",
        "empty reference mode",
    )
    references.connect(automation, source, target)
    references.connect(automation, text, target)
    wait_draft(
        automation,
        target,
        lambda value: "value['references'].length===2 && "
        "value['references'].some(slot=>"
        "slot['kind']=='node_reference' && "
        f"slot['source_node_id']==={json.dumps(source)} && "
        "slot['role']=='first_frame') && "
        "value['references'].some(slot=>"
        "slot['kind']=='node_reference' && "
        f"slot['source_node_id']==={json.dumps(text)} && "
        "slot['role']=='reference')",
        "empty reference slot",
    )
    harness.wait_for(
        automation,
        "const dock=document.querySelector("
        "'[data-testid=node-configuration-dock]');"
        "return [...dock.querySelectorAll('.configuration-text-pill span')]"
        ".some(element=>element.textContent.includes('有效文本引用'))",
        "empty reference text slot",
    )
    wait_configuration_idle(automation)
    click(automation, "[aria-label=生成]")
    harness.wait_for(
        automation,
        "const feedback=document.querySelector('.configuration-feedback')"
        "?.textContent||'';return "
        "feedback.includes('提交前需要至少 1 个首帧参考') && "
        "!feedback.includes('尚未包含可用内容') && "
        "!feedback.includes('提交前需要填写提示词或提供文本参考')",
        "empty reference submit gate",
    )
    assert not automation.eval(
        "return document.querySelector('.configuration-notice')"
        "?.textContent.includes('生成任务执行将在下一阶段接入')"
    )
    close_config(automation)
    previous.node_context(automation, source, "node-context-delete")
    harness.wait_for(
        automation,
        f"return !document.querySelector('[data-id=\"{source}\"]')",
        "empty reference source cleanup",
    )
    previous.node_context(automation, text, "node-context-delete")
    harness.wait_for(
        automation,
        f"return !document.querySelector('[data-id=\"{text}\"]')",
        "empty reference text cleanup",
    )


def verify_provider_task_lock(automation, pid, project, provider_id, node_id):
    database = app_config_database(pid)
    now = int(time.time() * 1000)
    task_id = f"e2e-lock-{now}"
    with sqlite3.connect(database, timeout=5) as connection:
        connection.execute(
            """
            INSERT INTO generation_tasks(
              id,project_id,node_id,node_kind,status,provider_id,model_id,
              input_mode,prompt,params_json,remote_task_id,
              supports_cancel,progress,error_message,created_at,updated_at
            ) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
            """,
            (
                task_id,
                project,
                node_id,
                "video",
                "queued",
                provider_id,
                "MiniMax-H3",
                "text-to-video",
                "",
                "{}",
                "",
                1,
                0,
                "",
                now,
                now,
            ),
        )
        connection.commit()
    try:
        open_provider_manager(automation)
        harness.wait_for(
            automation,
            "const values=await window.mygo.call('Generation.ListProviders');"
            f"return values.find(value=>value.id==={json.dumps(provider_id)})"
            ".locked_by_tasks===true",
            "provider task lock",
        )
        click(automation, f"[data-testid=provider-item-{provider_id}]")
        assert automation.eval(
            "return document.querySelector("
            "'[data-testid=provider-site-cn]').disabled===true && "
            "document.querySelector("
            "'[data-testid=provider-delete-button]').disabled===true"
        )
        harness.set_input(
            automation,
            "provider-api-key-input",
            "rotated-key",
        )
        harness.wait_for(
            automation,
            "return !!document.querySelector("
            "'[data-testid=provider-confirm-same-account]')",
            "same account confirmation",
        )
        click(automation, "[data-testid=provider-save-button]")
        harness.wait_for(
            automation,
            "return document.querySelector('.provider-feedback.is-error')"
            ".textContent.includes('同一账号')",
            "same account rotation gate",
        )
    finally:
        with sqlite3.connect(database, timeout=5) as connection:
            connection.execute(
                "DELETE FROM generation_tasks WHERE id=?",
                (task_id,),
            )
            connection.commit()
    click(automation, "[aria-label=关闭服务商管理]")
    harness.wait_for(
        automation,
        "return !!document.querySelector("
        "'[data-testid=provider-dirty-dialog][data-open]')",
        "provider close confirmation",
    )
    click(automation, "[data-testid=provider-dirty-discard]")
    harness.wait_for(
        automation,
        "return !document.querySelector("
        "'[data-testid=provider-manager-dialog]')",
        "provider manager close after discard",
    )
    open_provider_manager(automation)
    harness.wait_for(
        automation,
        "const values=await window.mygo.call('Generation.ListProviders');"
        f"return values.find(value=>value.id==={json.dumps(provider_id)})"
        ".locked_by_tasks===false",
        "provider task unlock",
    )
    click(automation, f"[data-testid=provider-item-{provider_id}]")
    assert automation.eval(
        "return document.querySelector("
        "'[data-testid=provider-site-cn]').disabled===false"
    )
    close_provider_manager(automation)


def assert_more_parameter_toggles(automation, expected, label):
    expected_js = json.dumps(list(expected.items()), ensure_ascii=False)
    harness.wait_for(
        automation,
        "const popover=document.querySelector("
        "'[data-testid=configuration-more-popover]');"
        "if(!popover)return false;"
        "const entries=[...popover.querySelectorAll('[data-parameter-key]')];"
        f"const expected=new Map({expected_js});"
        "return entries.length===expected.size && entries.every(entry=>{"
        "const control=entry.querySelector('[role=switch]');"
        "return !!control && control.getAttribute('aria-checked')==='false' && "
        "expected.get(entry.dataset.parameterKey)"
        "===entry.textContent.trim();"
        "})",
        label,
    )


def assert_footer_layout(metrics, expect_more):
    assert abs(
        metrics["dockWidth"] - min(640, metrics["viewportWidth"] - 32)
    ) <= 1, metrics
    assert metrics["modelNameWidth"] >= 40, metrics
    assert metrics["providerWidth"] >= 40, metrics
    assert metrics["footerScrollHeight"] <= metrics["footerClientHeight"] + 1, metrics
    assert metrics["footerScrollWidth"] <= metrics["footerClientWidth"] + 1, metrics
    assert metrics["modelTriggerWidth"] <= metrics["dockWidth"], metrics
    assert_dock_bounds(metrics, allow_subpixel=True)
    assert metrics["nodeTypeFullyVisible"], metrics
    assert metrics["singleLine"], metrics
    assert metrics["controlsWithinFooter"], metrics
    assert metrics["moreVisible"] == expect_more, metrics


def assert_stable_footer_anchors(before, after, label):
    assert before["viewportWidth"] == after["viewportWidth"], (label, before, after)
    for field in ("dockWidth", "dockLeft", "modelTriggerLeft", "generateLeft"):
        assert abs(after[field] - before[field]) <= 1, (label, field, before, after)


def verify_media_footer(automation, provider_id, expected_provider_name=None):
    video = add_node(automation, "video")
    open_config(automation, video)
    choose_model(automation, provider_id, "MiniMax-H3")
    wait_configuration_idle(automation)
    draft = get_draft(automation, video)
    assert draft["params"]["prompt_optimizer"] == "false", draft
    assert draft["params"]["fast_pretreatment"] == "false", draft
    metrics = measure_footer_width(automation)
    assert_footer_layout(metrics, True)
    assert metrics["inlineParameterCount"] == 3, metrics
    assert metrics["modelNameText"] == "MiniMax-H3", metrics
    if expected_provider_name is not None:
        assert expected_provider_name in automation.eval(
            "return document.querySelector("
            "'[data-testid=configuration-model-trigger]')"
            ".getAttribute('aria-label')"
        ), "model trigger lost the full provider name"
    else:
        assert metrics["modelNameFullyVisible"], metrics
        assert metrics["providerFullyVisible"], metrics
    anchors = metrics
    choose_model(automation, provider_id, "MiniMax-Hailuo-02")
    wait_configuration_idle(automation)
    assert_stable_footer_anchors(
        anchors,
        measure_footer_width(automation),
        "model switch",
    )
    choose_model(automation, provider_id, "MiniMax-H3")
    wait_configuration_idle(automation)
    click_text(automation, ".configuration-mode-tabs button", "文生视频")
    wait_configuration_idle(automation)
    mode_anchors = measure_footer_width(automation)
    click_text(automation, ".configuration-mode-tabs button", "首帧图生视频")
    wait_configuration_idle(automation)
    assert_stable_footer_anchors(
        mode_anchors,
        measure_footer_width(automation),
        "input mode switch",
    )
    click_text(automation, ".configuration-mode-tabs button", "全能参考")
    wait_configuration_idle(automation)
    click(automation, "[data-testid=configuration-model-trigger]")
    harness.wait_for(
        automation,
        "return !!document.querySelector("
        "'[data-testid=configuration-model-popover]')",
        "model options popover",
    )
    assert automation.eval(
        f"""
        const groups=[...document.querySelectorAll(
          '.configuration-model-group'
        )];
        const currentRows=[...document.querySelectorAll(
          '.configuration-model-option[role=option]'
        )].filter(row=>
          row.dataset.providerId==={json.dumps(provider_id)} &&
          row.dataset.modelId==='MiniMax-H3');
        const search=document.querySelector('[aria-label=搜索模型]');
        const status=document.querySelector(
          '[data-testid=configuration-model-status]'
        );
        return groups.length>=2 &&
          groups[0].querySelector(
            '.configuration-model-group-label'
          ).textContent==='当前使用' &&
          currentRows.length===1 &&
          currentRows[0].closest('.configuration-model-group')===groups[0] &&
          groups.slice(1).every(group=>group.textContent.includes('·')) &&
          !!search && search===document.activeElement &&
          !!status && status.getAttribute('role')==='status' &&
          status.textContent.includes('个可用模型')
        """
    ), "model combobox is missing pinning, provider groups, search or status"
    automation.eval(
        """
        const input=document.querySelector('[aria-label=搜索模型]');
        const base={bubbles:true,cancelable:true};
        input.dispatchEvent(new KeyboardEvent('keydown',{...base,key:'ArrowDown'}));
        return true
        """
    )
    first_highlight = automation.eval(
        "return document.querySelector('[aria-label=搜索模型]')"
        ".getAttribute('aria-activedescendant')"
    )
    assert first_highlight, "model combobox did not highlight on ArrowDown"
    automation.eval(
        """
        const input=document.querySelector('[aria-label=搜索模型]');
        const base={bubbles:true,cancelable:true};
        input.dispatchEvent(new KeyboardEvent('keydown',{...base,key:'ArrowDown'}));
        return true
        """
    )
    second_highlight = automation.eval(
        "return document.querySelector('[aria-label=搜索模型]')"
        ".getAttribute('aria-activedescendant')"
    )
    assert (
        second_highlight and second_highlight != first_highlight
    ), "model combobox did not move the highlight"
    highlighted_model = automation.eval(
        "const id=document.querySelector('[aria-label=搜索模型]')"
        ".getAttribute('aria-activedescendant');"
        "const row=document.getElementById(id);"
        "return row?{provider:row.dataset.providerId,model:row.dataset.modelId}:null"
    )
    assert highlighted_model, "model combobox lost the highlighted option"
    automation.eval(
        """
        document.querySelector('[aria-label=搜索模型]').dispatchEvent(
          new KeyboardEvent('keydown',{
            bubbles:true,cancelable:true,key:'Enter',
          })
        );
        return true
        """
    )
    wait_draft(
        automation,
        video,
        lambda value: "value['provider_id']=="
        + json.dumps(highlighted_model["provider"])
        + " && value['model_id']=="
        + json.dumps(highlighted_model["model"]),
        "model combobox keyboard selection",
    )
    harness.wait_for(
        automation,
        "return !document.querySelector("
        "'[data-testid=configuration-model-popover]') && "
        "document.activeElement?.dataset.testid==="
        "'configuration-model-trigger'",
        "model combobox selection focus return",
    )
    if highlighted_model["model"] != "MiniMax-H3":
        choose_model(automation, provider_id, "MiniMax-H3")
        wait_configuration_idle(automation)
    click(automation, "[data-testid=configuration-model-trigger]")
    harness.wait_for(
        automation,
        "return document.activeElement?.getAttribute('aria-label')"
        "==='搜索模型'",
        "model combobox reopen focus",
    )
    press_escape(automation, "[aria-label=搜索模型]")
    harness.wait_for(
        automation,
        "return !document.querySelector("
        "'[data-testid=configuration-model-popover]') && "
        "document.activeElement?.dataset.testid==="
        "'configuration-model-trigger'",
        "model combobox escape focus return",
    )
    click(automation, "[data-testid=configuration-model-trigger]")
    harness.wait_for(
        automation,
        "return document.activeElement?.getAttribute('aria-label')"
        "==='搜索模型'",
        "model combobox provider handoff open",
    )
    click(automation, "[data-testid=config-manage-providers]")
    harness.wait_for(
        automation,
        "const dialog=document.querySelector("
        "'[data-testid=provider-manager-dialog]');"
        "return !!dialog && "
        "!!document.activeElement?.closest("
        "'[data-testid=provider-manager-dialog]')",
        "model combobox provider manager focus handoff",
    )
    close_provider_manager(automation)
    click(automation, "[data-testid=configuration-more-trigger]")
    assert_more_parameter_toggles(
        automation,
        {
            "prompt_optimizer": "提示词优化",
            "fast_pretreatment": "快速预处理",
        },
        "media footer more parameters",
    )
    assert (
        automation.eval(
            "return document.querySelectorAll("
            "'[data-testid=configuration-more-popover] "
            ".configuration-more-group-title').length"
        )
        == 0
    ), "single-group more parameters must omit group titles"
    optimizer = '[data-parameter-key="prompt_optimizer"] [role="switch"]'
    optimizer_js = json.dumps(optimizer)
    idle_color = automation.eval(
        f"return getComputedStyle(document.querySelector({optimizer_js})).backgroundColor"
    )
    for value in ("true", "false"):
        click(automation, optimizer)
        harness.wait_for(
            automation,
            f"return document.querySelector({optimizer_js})"
            f".getAttribute('aria-checked')==={json.dumps(value)}",
            f"prompt optimizer checked {value}",
        )
        wait_configuration_idle(automation)
        assert get_draft(automation, video)["params"]["prompt_optimizer"] == value
        if value == "true":
            assert automation.eval(
                f"return getComputedStyle(document.querySelector({optimizer_js})).backgroundColor"
            ) != idle_color
    press_escape(
        automation,
        "[data-testid=configuration-more-popover]",
    )
    harness.wait_for(
        automation,
        "return !document.querySelector("
        "'[data-testid=configuration-more-popover]')",
        "media footer more close",
    )
    if metrics["viewportWidth"] >= 1000:
        verify_compact_more_groups(
            automation,
            regular_count=3,
            advanced_count=2,
            expected_titles=["常用参数", "生成优化"],
        )
    close_config(automation)
    previous.node_context(automation, video, "node-context-delete")
    harness.wait_for(
        automation,
        f"return !document.querySelector('[data-id=\"{video}\"]')",
        "media footer node cleanup",
    )
    return metrics


def verify_compact_more_groups(
    automation,
    regular_count,
    advanced_count,
    expected_titles,
):
    original = automation.eval("return {width:innerWidth,height:innerHeight}")
    try:
        for _ in range(8):
            if automation.eval("return innerWidth <= 760"):
                break
            automation.menu("View", "Zoom In")
            time.sleep(0.12)
        harness.wait_for(
            automation,
            "return innerWidth <= 760",
            "compact footer viewport",
        )
        harness.wait_for(
            automation,
            "const dock=document.querySelector("
            "'[data-testid=node-configuration-dock]');"
            "return dock && Math.abs(dock.getBoundingClientRect().width"
            "-Math.min(640,innerWidth-32))<=1",
            "compact footer dock width",
        )
        metrics = measure_footer_width(automation)
        assert metrics["inlineParameterCount"] == 0, metrics
        assert metrics["moreVisible"], metrics
        assert metrics["singleLine"], metrics
        click(automation, "[data-testid=configuration-more-trigger]")
        harness.wait_for(
            automation,
            "return !!document.querySelector("
            "'[data-testid=configuration-more-popover]')",
            "compact more popover",
        )
        assert automation.eval(
            "return [...document.querySelectorAll("
            "'[data-testid=configuration-more-popover] "
            ".configuration-more-group-title')].map(title=>title.textContent)"
        ) == expected_titles, "compact more parameter groups"
        assert automation.eval(
            "return document.querySelectorAll("
            "'[data-testid=configuration-more-popover] "
            "[data-parameter-key]').length"
        ) == regular_count + advanced_count, "compact more parameter rows"
        press_escape(automation, "[data-testid=configuration-more-popover]")
        harness.wait_for(
            automation,
            "return !document.querySelector("
            "'[data-testid=configuration-more-popover]')",
            "compact more close",
        )
    finally:
        automation.menu("View", "Actual Size")
        harness.wait_for(
            automation,
            f"return innerWidth === {original['width']} && "
            f"innerHeight === {original['height']}",
            "compact footer viewport restore",
        )


def verify_more_popover_short_viewport(automation):
    original = automation.eval("return {width:innerWidth,height:innerHeight}")
    try:
        for _ in range(14):
            if automation.eval("return innerWidth <= 426"):
                break
            automation.menu("View", "Zoom In")
            time.sleep(0.12)
        harness.wait_for(
            automation,
            "return innerWidth <= 426",
            "300% more popover viewport",
        )
        click(automation, "[data-testid=configuration-more-trigger]")
        harness.wait_for(
            automation,
            "const popover=document.querySelector("
            "'[data-testid=configuration-more-popover]');"
            "return !!popover && getComputedStyle(popover)"
            ".maxHeight.endsWith('px')",
            "short viewport more popover",
        )
        short = automation.eval(
            """
            const popover=document.querySelector(
              '[data-testid=configuration-more-popover]');
            const style=getComputedStyle(popover);
            const rows=[...popover.querySelectorAll('[data-parameter-key]')];
            const last=rows[rows.length-1];
            last.scrollIntoView({block:'nearest'});
            const p=popover.getBoundingClientRect();
            const l=last.getBoundingClientRect();
            return {
              scrollHeight:popover.scrollHeight,
              clientHeight:popover.clientHeight,
              overflowY:style.overflowY,
              lastKey:last.dataset.parameterKey,
              lastInside:l.top>=p.top-0.5&&l.bottom<=p.bottom+0.5,
              lastVisible:l.top>=0&&l.bottom<=innerHeight,
            };
            """
        )
        assert short["overflowY"] == "auto", short
        assert short["scrollHeight"] > short["clientHeight"], short
        assert short["lastKey"] == "format", short
        assert short["lastInside"] and short["lastVisible"], short
        press_escape(automation, "[data-testid=configuration-more-popover]")
        harness.wait_for(
            automation,
            "return !document.querySelector("
            "'[data-testid=configuration-more-popover]')",
            "short viewport more close",
        )
    finally:
        automation.menu("View", "Actual Size")
        harness.wait_for(
            automation,
            f"return innerWidth === {original['width']} && "
            f"innerHeight === {original['height']}",
            "more popover viewport restore",
        )
    click(automation, "[data-testid=configuration-more-trigger]")
    harness.wait_for(
        automation,
        "const popover=document.querySelector("
        "'[data-testid=configuration-more-popover]');"
        "return !!popover && getComputedStyle(popover)"
        ".maxHeight.endsWith('px')",
        "normal viewport more popover",
    )
    normal = automation.eval(
        """
        const popover=document.querySelector(
          '[data-testid=configuration-more-popover]');
        return {
          scrollHeight:popover.scrollHeight,
          clientHeight:popover.clientHeight,
          titles:[...popover.querySelectorAll(
            '.configuration-more-group-title')].map(node=>node.textContent),
          rows:[...popover.querySelectorAll(
            '[data-parameter-key]')].map(row=>row.dataset.parameterKey),
        };
        """
    )
    assert normal["scrollHeight"] <= normal["clientHeight"], normal
    assert normal["titles"] == ["表达与优化", "输出规格"], normal
    assert normal["rows"] == [
        "emotion",
        "english_normalization",
        "format",
    ], normal
    press_escape(automation, "[data-testid=configuration-more-popover]")
    harness.wait_for(
        automation,
        "return !document.querySelector("
        "'[data-testid=configuration-more-popover]')",
        "normal viewport more close",
    )


def verify_image_advanced_parameters(automation, provider_id):
    image = add_node(automation, "image")
    open_config(automation, image)
    choose_model(automation, provider_id, "MiniMax-H3-Image")
    wait_configuration_idle(automation)
    draft = get_draft(automation, image)
    assert draft["params"]["prompt_optimizer"] == "false", draft
    assert draft["params"]["aigc_watermark"] == "false", draft
    metrics = measure_footer_width(automation)
    assert_footer_layout(metrics, True)
    assert metrics["inlineParameterCount"] == 2, metrics
    click(automation, "[data-testid=configuration-more-trigger]")
    assert_more_parameter_toggles(
        automation,
        {
            "prompt_optimizer": "提示词优化",
            "aigc_watermark": "AIGC 水印",
        },
        "image footer advanced parameters",
    )
    assert automation.eval(
        "return [...document.querySelectorAll("
        "'[data-testid=configuration-more-popover] "
        ".configuration-more-group-title')].map(title=>title.textContent)"
    ) == ["生成优化", "输出规格"], "image advanced parameters lost their groups"
    press_escape(
        automation,
        "[data-testid=configuration-more-popover]",
    )
    close_config(automation)
    previous.node_context(automation, image, "node-context-delete")
    harness.wait_for(
        automation,
        f"return !document.querySelector('[data-id=\"{image}\"]')",
        "image footer node cleanup",
    )


def regular_parameter_count(automation, provider_id, model_id, node_kind):
    return automation.eval(
        f"const models=await window.mygo.call("
        f"'Generation.ListModels',{json.dumps(node_kind)});"
        "const model=models.find(value=>"
        f"value.provider_id==={json.dumps(provider_id)}&&"
        f"value.id==={json.dumps(model_id)});"
        "if(!model)throw new Error('missing footer model capabilities');"
        "return model.parameters.filter(parameter=>!parameter.advanced).length"
    )


def verify_footer_width(automation, provider, model_id, media_provider_id):
    text = add_node(automation, "text")
    open_config(automation, text)
    choose_model(automation, provider["id"], model_id)
    wait_configuration_idle(automation)
    click(automation, "[data-testid=configuration-model-trigger]")
    harness.wait_for(
        automation,
        "return !!document.querySelector("
        "'[data-testid=config-manage-providers]')",
        "configuration provider manager entry",
    )
    click(automation, "[data-testid=config-manage-providers]")
    harness.wait_for(
        automation,
        "return !!document.querySelector("
        "'[data-testid=provider-manager-dialog]')",
        "configuration provider manager",
    )
    press_escape(automation, "[data-testid=provider-manager-dialog]")
    harness.wait_for(
        automation,
        "return !document.querySelector("
        "'[data-testid=provider-manager-dialog]')",
        "configuration provider manager escape",
    )
    harness.wait_for(
        automation,
        "return document.activeElement===document.querySelector("
        "'[data-testid=node-configuration-dock]')",
        "configuration focus return",
    )
    metrics = measure_footer_width(automation)
    assert_footer_layout(metrics, True)
    assert metrics["inlineParameterCount"] == regular_parameter_count(
        automation,
        provider["id"],
        model_id,
        "text",
    ), metrics
    assert metrics["modelNameText"] == model_id, metrics
    trigger_label = automation.eval(
        "return document.querySelector("
        "'[data-testid=configuration-model-trigger]')"
        ".getAttribute('aria-label')"
    )
    assert model_id in trigger_label, trigger_label
    assert provider["name"] in trigger_label, trigger_label
    close_config(automation)
    result = verify_media_footer(
        automation,
        media_provider_id,
        LONG_MEDIA_PROVIDER_NAME,
    )
    verify_image_advanced_parameters(automation, media_provider_id)
    return result


def measure_footer_width(automation):
    return automation.eval(
        """
        const footer=document.querySelector('.configuration-footer');
        const dock=document.querySelector(
          '[data-testid=node-configuration-dock]'
        );
        const trigger=document.querySelector(
          '[data-testid=configuration-model-trigger]'
        );
        const name=document.querySelector('.configuration-model-name');
        const provider=document.querySelector(
          '.configuration-model-provider'
        );
        const more=document.querySelector(
          '[data-testid=configuration-more-trigger]'
        );
        const nodeType=footer.querySelector(
          ':scope > .configuration-node-type'
        );
        const nodeTypeLabel=nodeType?.querySelector(':scope > span');
        const rect=element=>element.getBoundingClientRect();
        const controls=[...footer.children].map(element=>element.getBoundingClientRect());
        const footerRect=rect(footer);
        const generate=footer.querySelector('.configuration-generate');
        return {
          viewportWidth:innerWidth,
          viewportHeight:innerHeight,
          dockWidth:rect(dock).width,
          dockLeft:rect(dock).left,
          modelTriggerLeft:rect(trigger).left,
          generateLeft:generate ? rect(generate).left : 0,
          footerWidth:footerRect.width,
          footerClientWidth:footer.clientWidth,
          footerScrollWidth:footer.scrollWidth,
          footerClientHeight:footer.clientHeight,
          footerScrollHeight:footer.scrollHeight,
          dockClientHeight:dock.clientHeight,
          dockScrollHeight:dock.scrollHeight,
          modelTriggerWidth:rect(trigger).width,
          modelNameWidth:rect(name).width,
          modelNameText:name.textContent.trim(),
          providerWidth:provider ? rect(provider).width : 0,
          providerText:provider?.textContent.trim()??'',
          nodeTypeText:nodeType?.textContent.trim()??'',
          nodeTypeFullyVisible:Boolean(
            nodeTypeLabel &&
            getComputedStyle(nodeTypeLabel).textOverflow!=='ellipsis' &&
            nodeTypeLabel.scrollWidth<=nodeTypeLabel.clientWidth+1
          ),
          modelNameFullyVisible:name.scrollWidth<=name.clientWidth+1,
          providerFullyVisible:Boolean(
            provider && provider.scrollWidth<=provider.clientWidth+1
          ),
          inlineParameterCount:footer.querySelectorAll(
            ':scope > .configuration-parameter, '
            + ':scope > .configuration-toggle, '
            + ':scope > .configuration-dynamic-trigger'
          ).length,
          moreVisible:Boolean(more),
          singleLine:footer.clientHeight<=40,
          controlsWithinFooter:controls.every(
            value=>value.bottom<=footerRect.bottom+1 &&
              value.right<=footerRect.right+1
          ),
        }
        """
    )


def verify_narrow_footer_layout(automation):
    try:
        for _ in range(6):
            automation.menu("View", "Zoom In")
        harness.wait_for(
            automation,
            "return innerWidth < 588",
            "narrow footer viewport",
        )
        harness.wait_for(
            automation,
            "const dock=document.querySelector("
            "'[data-testid=node-configuration-dock]');"
            "return dock && Math.abs(dock.getBoundingClientRect().width"
            "-Math.min(556,innerWidth-32))<=1",
            "narrow footer dock contraction",
        )
        metrics = measure_footer_width(automation)
        assert metrics["viewportWidth"] < 588, metrics
        assert_dock_bounds(metrics)
        assert abs(
            metrics["dockWidth"] - min(556, metrics["viewportWidth"] - 32)
        ) <= 1, metrics
        assert metrics["singleLine"], metrics
        assert (
            metrics["footerScrollWidth"]
            <= metrics["footerClientWidth"] + 1
        ), metrics
    finally:
        automation.menu("View", "Actual Size")
        harness.wait_for(
            automation,
            "return innerWidth === 1280 && innerHeight === 860",
            "narrow footer viewport restore",
        )


def flow(automation, window, _pid, screenshot):
    project = harness.create_project(automation, "Ticket 06")
    verify_hud_provider_click(automation)
    media_provider_id = ensure_minimax_provider(automation)

    image = add_node(automation, "image")
    video = add_node(automation, "video")
    text = add_node(automation, "text")
    paths = previous.samples()
    original = str(paths["primary"][0])
    replacement = str(paths["replacement"][0])
    scene_video_path = previous.MEDIA_DIR / "scene-config.mp4"
    subprocess.run(
        [
            "ffmpeg",
            "-v",
            "error",
            "-f",
            "lavfi",
            "-i",
            "color=c=0x355f6b:size=160x90:rate=24",
            "-t",
            "2",
            "-c:v",
            "libx264",
            str(scene_video_path),
        ],
        check=True,
    )
    source_asset = import_node_media(automation, image, original)

    references.connect(automation, image, video)
    harness.wait_for(
        automation,
        "return document.querySelectorAll('.react-flow__edge').length===1",
        "node reference edge",
    )

    open_config(automation, video)
    click_text(automation, ".configuration-mode-tabs button", "文生视频")
    wait_draft(
        automation,
        video,
        lambda value: "value['input_mode']=='text-to-video'",
        "configuration shell text video mode",
    )
    geometry = automation.eval(
        f"""
        const node=document.querySelector('[data-id="{video}"]').getBoundingClientRect();
        const dock=document.querySelector('[data-testid=node-configuration-dock]').getBoundingClientRect();
        const canvas=document.querySelector('.flow-canvas').getBoundingClientRect();
        return {{
          width:dock.width,topGap:dock.top-node.bottom,
          bottomGap:node.top-dock.bottom,
          centerGap:Math.abs((dock.left+dock.width/2)-(node.left+node.width/2)),
          canvasWidth:canvas.width,
          viewportWidth:innerWidth,
        }}
        """
    )
    assert_dock_bounds(geometry)
    assert (
        abs(geometry["topGap"] - 12) < 1.5
        or abs(geometry["bottomGap"] - 12) < 1.5
    ), geometry
    assert geometry["centerGap"] < 1.5, geometry
    verify_narrow_footer_layout(automation)
    assert_configuration_shell(automation)
    assert automation.eval(
        "return document.querySelectorAll("
        "'.configuration-quota .quota-chip').length===0"
    )
    click_text(automation, ".configuration-mode-tabs button", "全能参考")
    wait_draft(
        automation,
        video,
        lambda value: "value['input_mode']=='omni-reference'",
        "omni reference mode",
    )
    harness.wait_for(
        automation,
        "return document.querySelectorAll("
        "'.configuration-quota .quota-chip').length===3",
        "omni quota chips",
    )
    assert_quota(automation, ["图片参考", "视频参考", "音频参考"])
    click_text(automation, ".configuration-mode-tabs button", "文生视频")
    wait_draft(
        automation,
        video,
        lambda value: "value['input_mode']=='text-to-video'",
        "text video mode",
    )
    harness.wait_for(
        automation,
        "return document.querySelectorAll("
        "'.configuration-quota .quota-chip').length===0",
        "quota hidden without media limits",
    )
    harness.wait_for(
        automation,
        "return document.querySelector('[data-slot-asset]')?.dataset.slotAsset==="
        + json.dumps(source_asset),
        "linked reference slot",
    )

    open_reference_picker(automation)
    harness.wait_for(
        automation,
        "return document.querySelector('[data-testid=reference-picker-dialog]')"
        ".textContent.includes('当前输入模式不支持媒体参考')",
        "empty reference mode",
    )
    assert automation.eval(
        "const cards=[...document.querySelectorAll('[data-testid^=reference-asset-]')];"
        "return cards.length>0 && "
        "cards.every(card=>card.getAttribute('aria-disabled')==='true')"
    ), "incompatible cards stay visible but disabled"
    press_escape(automation, "[data-testid=reference-picker-dialog]")
    harness.wait_for(
        automation,
        "return !document.querySelector('[data-testid=reference-picker-dialog]') && "
        "!!document.querySelector('[data-testid=node-configuration-dock]')",
        "empty reference close layer",
    )

    references.connect(automation, text, video)
    harness.wait_for(
        automation,
        "return document.querySelectorAll('.react-flow__edge').length===2 && "
        "!!document.querySelector('[aria-label=断开文本引用]')",
        "text reference pill",
    )
    automation.eval(
        f"await window.mygo.call('Nodes.UpdateTextNodeBody',{json.dumps(text)},'来源文本实时刷新');"
        "return true"
    )
    harness.wait_for(
        automation,
        "return [...document.querySelectorAll('.configuration-text-pill span')]"
        ".some(element=>element.textContent.includes('来源文本实时刷新'))",
        "source node resource refresh",
    )
    click(automation, "[aria-label=断开文本引用]")
    wait_draft(
        automation,
        video,
        lambda value: "value['references'].every("
        "slot=>slot['kind']!='node_reference'||slot['source_node_id']!="
        + json.dumps(text)
        + ")",
        "text reference removal",
    )
    harness.wait_for(
        automation,
        "return document.querySelectorAll('.react-flow__edge').length===1 && "
        "!document.querySelector('[aria-label=断开文本引用]')",
        "text reference edge removal",
    )
    automation.eval(
        "document.querySelector('[data-testid=node-configuration-dock]').dispatchEvent("
        "new KeyboardEvent('keydown',{key:'z',ctrlKey:true,bubbles:true,cancelable:true}));return true"
    )
    wait_draft(
        automation,
        video,
        lambda value: "value['references'].some("
        "slot=>slot['kind']=='node_reference'&&slot['source_node_id']=="
        + json.dumps(text)
        + ")",
        "text reference undo",
    )
    harness.wait_for(
        automation,
        "return document.querySelectorAll('.react-flow__edge').length===2 && "
        "!!document.querySelector('[aria-label=断开文本引用]')",
        "text reference edge undo",
    )
    click(automation, "[aria-label=断开文本引用]")
    wait_draft(
        automation,
        video,
        lambda value: "value['references'].length===1",
        "text reference cleanup",
    )
    harness.wait_for(
        automation,
        "return document.querySelectorAll('.react-flow__edge').length===1",
        "text reference cleanup edge",
    )

    set_prompt(automation, "视频提示词")
    wait_draft(
        automation,
        video,
        lambda value: "value['prompt']=='视频提示词'",
        "prompt save",
    )
    wait_configuration_idle(automation)
    overlay_prompt_before = get_draft(automation, video)
    open_reference_picker(automation)
    automation.eval(
        """
        const target=document.querySelector(
          '[data-testid=reference-picker-dialog] [aria-label=关闭参考素材窗口]'
        );
        if(!target)throw new Error('missing reference picker close button');
        target.focus();
        target.dispatchEvent(new KeyboardEvent('keydown',{
          key:'z',ctrlKey:true,bubbles:true,cancelable:true,
        }));
        target.dispatchEvent(new KeyboardEvent('keydown',{
          key:'y',ctrlKey:true,bubbles:true,cancelable:true,
        }));
        return true
        """
    )
    time.sleep(0.3)
    assert get_draft(automation, video) == overlay_prompt_before, (
        "reference picker let an undo shortcut reach the background draft"
    )
    press_escape(automation, "[data-testid=reference-picker-dialog]")
    harness.wait_for(
        automation,
        "return !document.querySelector('[data-testid=reference-picker-dialog]')",
        "reference picker overlay undo close",
    )

    original_mode = automation.eval(
        """
        const button=document.querySelector(
          '.configuration-mode-tabs button.is-active'
        );
        if(!button)throw new Error('missing active input mode');
        return button.textContent.trim()
        """
    )
    other_mode = automation.eval(
        """
        const button=[...document.querySelectorAll(
          '.configuration-mode-tabs button'
        )].find(value=>!value.classList.contains('is-active'));
        if(!button)throw new Error('missing alternate input mode');
        button.click();
        return button.textContent.trim()
        """
    )
    harness.wait_for(
        automation,
        "return document.querySelector("
        "'.configuration-mode-tabs button.is-active')"
        f"?.textContent.trim()==={json.dumps(other_mode)}",
        "prompt history mode switch",
    )
    set_prompt(automation, "模式历史基准")
    wait_draft(
        automation,
        video,
        lambda value: "value['prompt']=='模式历史基准'",
        "prompt history baseline",
    )
    time.sleep(0.65)
    automation.eval(
        """
        const editor=document.querySelector(
          '.node-configuration .configuration-prompt-input'
        )?.editor;
        if(!editor)throw new Error('missing prompt editor');
        editor.commands.focus('end');
        const {from,to}=editor.state.selection;
        editor.view.dispatch(
          editor.state.tr.insertText('追加一',from,to).scrollIntoView()
        );
        return true
        """
    )
    time.sleep(0.65)
    automation.eval(
        """
        const editor=document.querySelector(
          '.node-configuration .configuration-prompt-input'
        )?.editor;
        if(!editor)throw new Error('missing prompt editor');
        editor.commands.focus('end');
        const {from,to}=editor.state.selection;
        editor.view.dispatch(
          editor.state.tr.insertText('追加二',from,to).scrollIntoView()
        );
        return true
        """
    )
    wait_draft(
        automation,
        video,
        lambda value: "value['prompt']=='模式历史基准追加一追加二'",
        "prompt history typed",
    )
    press_prompt_key(automation, "z")
    wait_draft(
        automation,
        video,
        lambda value: "value['prompt']=='模式历史基准追加一'",
        "prompt history first undo",
    )
    assert automation.eval(
        """
        return document.querySelector(
          '.configuration-mode-tabs button.is-active'
        )?.textContent.trim()
        """
    ) == other_mode
    press_prompt_key(automation, "z")
    wait_draft(
        automation,
        video,
        lambda value: "value['prompt']=='模式历史基准'",
        "prompt history second undo",
    )
    assert automation.eval(
        """
        return document.querySelector(
          '.configuration-mode-tabs button.is-active'
        )?.textContent.trim()
        """
    ) == other_mode, "prompt undo changed the input mode"
    press_prompt_key(automation, "y")
    wait_draft(
        automation,
        video,
        lambda value: "value['prompt']=='模式历史基准追加一'",
        "prompt history ctrl y",
    )
    press_prompt_key(automation, "z", shift=True)
    wait_draft(
        automation,
        video,
        lambda value: "value['prompt']=='模式历史基准追加一追加二'",
        "prompt history shift ctrl z",
    )
    press_prompt_key(automation, "z")
    wait_draft(
        automation,
        video,
        lambda value: "value['prompt']=='模式历史基准追加一'",
        "prompt history cleanup first",
    )
    press_prompt_key(automation, "z")
    wait_draft(
        automation,
        video,
        lambda value: "value['prompt']=='模式历史基准'",
        "prompt history cleanup second",
    )
    automation.eval(
        f"""
        const button=[...document.querySelectorAll(
          '.configuration-mode-tabs button'
        )].find(value=>value.textContent.trim()==={json.dumps(original_mode)});
        if(!button)throw new Error('missing original input mode');
        button.click();
        return true
        """
    )
    wait_configuration_idle(automation)
    set_prompt(automation, "视频提示词")
    wait_draft(
        automation,
        video,
        lambda value: "value['prompt']=='视频提示词'",
        "prompt restored after history check",
    )
    automation.eval(
        "window.__sameDock=document.querySelector('[data-testid=node-configuration-dock]');return true"
    )
    references.real_click(automation, f'[data-id="{video}"] .node-main-card')
    time.sleep(0.36)
    assert automation.eval(
        "return document.querySelector('[data-testid=node-configuration-dock]')===window.__sameDock"
    )
    assert get_draft(automation, video)["prompt"] == "视频提示词"

    open_reference_picker(automation)
    press_escape(automation, "[data-testid=reference-picker-dialog]")
    harness.wait_for(
        automation,
        "return !document.querySelector('[data-testid=reference-picker-dialog]') && "
        "!!document.querySelector('[data-testid=node-configuration-dock]')",
        "reference picker escape layer",
    )
    automation.eval(
        f"""
        const node=document.querySelector('[data-id="{video}"]');
        const bounds=node.getBoundingClientRect();
        node.dispatchEvent(new MouseEvent('contextmenu',{{
          bubbles:true,cancelable:true,clientX:bounds.left+24,clientY:bounds.top+24,
        }}));
        return true
        """
    )
    harness.wait_for(
        automation,
        "return !!document.querySelector('[data-testid=node-context-menu]')",
        "node context menu",
    )
    automation.eval(
        "document.activeElement.dispatchEvent(new KeyboardEvent('keydown',"
        "{key:'Escape',bubbles:true,cancelable:true}));return true"
    )
    harness.wait_for(
        automation,
        "return !document.querySelector('[data-testid=node-context-menu]') && "
        "!!document.querySelector('[data-testid=node-configuration-dock]')",
        "context menu escape layer",
    )

    click(automation, "[aria-label='移除参考素材 1']")
    wait_draft(
        automation,
        video,
        lambda value: "value['references'].length===0",
        "reference removal",
    )
    harness.wait_for(
        automation,
        "return document.querySelectorAll('.react-flow__edge').length===0",
        "edge removal",
    )
    references.connect(automation, image, video)
    wait_draft(
        automation,
        video,
        lambda value: "value['references'].length===1",
        "reference reconnect",
    )
    harness.wait_for(
        automation,
        "return document.querySelector('[data-slot-asset]')"
        f"?.dataset.slotAsset==={json.dumps(source_asset)}",
        "reference reconnect refresh",
    )

    click_text(automation, ".configuration-mode-tabs button", "全能参考")
    wait_draft(
        automation,
        video,
        lambda value: "value['input_mode']=='omni-reference'",
        "omni input mode",
    )

    automation.eval(
        """
        (() => {
          const handler=window.webkit.messageHandlers.mygo;
          window.__kurobakoPreviousPostMessage=handler.postMessage.bind(handler);
          window.__kurobakoReferenceCounts={};
          handler.postMessage=(message)=>{
            try {
              const payload=JSON.parse(message.slice(message.indexOf('{')));
              if(payload?.t==='call'&&payload.m){
                window.__kurobakoReferenceCounts[payload.m]=
                  (window.__kurobakoReferenceCounts[payload.m]??0)+1;
              }
            } catch {}
            return window.__kurobakoPreviousPostMessage(message);
          };
          return true;
        })()
        """
    )
    try:
        automation.eval(
            """
            const handler=window.webkit.messageHandlers.mygo;
            window.__kurobakoCountingPostMessage=handler.postMessage;
            window.__kurobakoHeldCanvasMessages=[];
            handler.postMessage=(message)=>{
              try {
                const payload=JSON.parse(message.slice(message.indexOf('{')));
                if(payload?.t==='call'&&payload.m==='Projects.GetCanvas'){
                  window.__kurobakoHeldCanvasMessages.push(message);
                  return;
                }
              } catch {}
              return window.__kurobakoCountingPostMessage(message);
            };
            return true
            """
        )
        open_reference_picker(automation)
        harness.wait_for(
            automation,
            "return window.__kurobakoHeldCanvasMessages.length===1",
            "held canvas read",
        )
        click(automation, "[data-testid=reference-tab-local]")
        harness.wait_for(
            automation,
            "return document.querySelector('[data-testid=reference-tab-local]')"
            ".getAttribute('aria-selected')==='true' && "
            "!!document.querySelector('.reference-local-upload')",
            "local reference view",
        )
        automation.eval(
            """
            const handler=window.webkit.messageHandlers.mygo;
            const held=window.__kurobakoHeldCanvasMessages;
            handler.postMessage=window.__kurobakoCountingPostMessage;
            delete window.__kurobakoCountingPostMessage;
            delete window.__kurobakoHeldCanvasMessages;
            for(const message of held) handler.postMessage(message);
            return held.length
            """
        )
        automation.eval(
            f"await window.mygo.call('Projects.GetProject',{json.dumps(project)});"
            "await new Promise(resolve=>setTimeout(resolve,100));"
            "return true"
        )
        assert automation.eval(
            "return document.querySelector('[data-testid=reference-tab-local]')"
            ".getAttribute('aria-selected')==='true' && "
            "!!document.querySelector('.reference-local-upload') && "
            "!document.querySelector('[data-testid^=reference-asset-]')"
        ), "late canvas response replaced the local reference view"
        automation.eval("window.__kurobakoReferenceCounts={};return true")
        click(automation, "[data-testid=reference-tab-canvas]")
        harness.wait_for(
            automation,
            f"return !!document.querySelector('[data-testid=reference-asset-{source_asset}]')",
            "canvas source assets",
        )
        reference_counts = automation.eval(
            "return window.__kurobakoReferenceCounts"
        )
        assert reference_counts.get("Projects.GetCanvas", 0) == 1, reference_counts
        assert reference_counts.get("Assets.GetAsset", 0) == 0, reference_counts
        assert not automation.eval(
            "return document.querySelector('[data-testid=reference-picker-dialog]').textContent.includes('文本节点')"
        )
    finally:
        automation.eval(
            "const handler=window.webkit.messageHandlers.mygo;"
            "handler.postMessage=window.__kurobakoPreviousPostMessage;"
            "delete window.__kurobakoPreviousPostMessage;"
            "delete window.__kurobakoReferenceCounts;"
            "delete window.__kurobakoCountingPostMessage;"
            "delete window.__kurobakoHeldCanvasMessages;"
            "return true"
        )
    choose_picker_asset(automation, source_asset)
    wait_draft(
        automation,
        video,
        lambda value: "value['references'].filter(slot=>slot['kind']=='independent_asset').length===1",
        "canvas independent asset",
    )

    open_reference_picker(automation)
    click(automation, "[data-testid=reference-tab-project]")
    harness.wait_for(
        automation,
        f"return !!document.querySelector('[data-testid=reference-asset-{source_asset}]')",
        "project assets",
    )
    choose_picker_asset(automation, source_asset)
    wait_draft(
        automation,
        video,
        lambda value: "value['references'].length===3",
        "project independent asset",
    )

    previous.install_native_responses(automation, {"MediaFiles.ChooseMedia": replacement})
    open_reference_picker(automation)
    click(automation, "[data-testid=reference-tab-local]")
    click(automation, ".reference-local-upload")
    harness.wait_for(
        automation,
        "return !document.querySelector('[data-testid=reference-picker-dialog]')",
        "local reference close",
    )
    harness.wait_for(
        automation,
        "return (await window.mygo.call('Nodes.GetNodeDraft',"
        + json.dumps(video)
        + ")).references.length===4",
        "local independent asset",
    )
    replacement_asset = get_draft(automation, video)["references"][3]["asset_id"]

    automation.eval(
        previous.file_event_script(
            "dropped-reference.png", 5, 2, ".configuration-slots"
        )
    )
    harness.wait_for(
        automation,
        "return (await window.mygo.call('Nodes.GetNodeDraft',"
        + json.dumps(video)
        + ")).references.length===5",
        "dropped reference",
    )
    before_order = [
        slot["asset_id"] for slot in get_draft(automation, video)["references"]
    ]
    assert len(set(before_order)) >= 3, before_order
    wait_configuration_idle(automation)
    drag_slot(automation, 1, 5)
    expected_order = before_order[1:] + [before_order[0]]
    harness.wait_for(
        automation,
        "return JSON.stringify((await window.mygo.call('Nodes.GetNodeDraft',"
        + json.dumps(video)
        + ")).references.map(slot=>slot.asset_id))==="
        + json.dumps(
            json.dumps(expected_order, separators=(",", ":"))
        ),
        "slot reorder",
    )
    pointer_order = [
        slot["asset_id"] for slot in get_draft(automation, video)["references"]
    ]

    keyboard_reorder_slot(automation, 4)
    harness.wait_for(
        automation,
        "return JSON.stringify((await window.mygo.call('Nodes.GetNodeDraft',"
        + json.dumps(video)
        + ")).references.map(slot=>slot.asset_id))!=="
        + json.dumps(json.dumps(pointer_order, separators=(",", ":"))),
        "keyboard slot reorder",
    )
    keyboard_order = [
        slot["asset_id"] for slot in get_draft(automation, video)["references"]
    ]
    assert keyboard_order != pointer_order, keyboard_order
    assert sorted(keyboard_order) == sorted(pointer_order), (
        keyboard_order,
        pointer_order,
    )
    uri_path = Path(replacement).resolve()
    uri_value = uri_path.as_uri()
    wait_configuration_idle(automation)
    references_before_uri = len(get_draft(automation, video)["references"])
    root_uri_drop = automation.eval(
        f"""
        const target=document.querySelector('.configuration-prompt-well');
        if(!target)throw new Error('missing prompt well');
        const data={{
          types:['text/uri-list'],files:[],items:[],
          getData:type=>type==='text/uri-list'?{json.dumps(uri_value)}:'',
        }};
        const event=new Event('drop',{{bubbles:true,cancelable:true}});
        Object.defineProperty(event,'dataTransfer',{{value:data}});
        target.dispatchEvent(event);
        return event.defaultPrevented;
        """
    )
    assert root_uri_drop is True
    time.sleep(0.25)
    assert (
        len(get_draft(automation, video)["references"])
        == references_before_uri
    ), "URI-list drop escaped the configuration dock to the canvas"
    automation.eval(
        f"""
        const target=document.querySelector('.configuration-slots');
        if(!target)throw new Error('missing reference slots');
        const data={{
          types:['text/uri-list'],files:[],items:[],
          dropEffect:'copy',
          getData:type=>type==='text/uri-list'?{json.dumps(uri_value)}:'',
        }};
        const bounds=target.getBoundingClientRect();
        const event=new Event('drop',{{bubbles:true,cancelable:true}});
        Object.defineProperties(event,{{
          clientX:{{value:bounds.left+bounds.width/2}},
          clientY:{{value:bounds.top+bounds.height/2}},
          dataTransfer:{{value:data}},
        }});
        target.dispatchEvent(event);
        return event.defaultPrevented;
        """
    )
    wait_draft(
        automation,
        video,
        lambda value: (
            f"value['references'].length=={references_before_uri + 1}"
        ),
        "URI-list reference import",
    )
    uri_asset = automation.eval(
        "const value=await window.mygo.call('Nodes.GetNodeDraft',"
        + json.dumps(video)
        + ");return await window.mygo.call('Assets.GetAsset',"
        "value.references[value.references.length-1].asset_id)"
    )
    assert uri_asset["name"] == uri_path.name, uri_asset
    close_config(automation)

    quota_video = add_node_at(automation, "video", 300, 520)
    open_config(automation, quota_video)
    click_text(automation, ".configuration-mode-tabs button", "首帧图生视频")
    wait_draft(
        automation,
        quota_video,
        lambda value: "value['input_mode']=='first-frame'",
        "quota first frame mode",
    )
    open_reference_picker(automation)
    quota_name = get_node(automation, quota_video)["name"]
    source_name = get_node(automation, image)["name"]
    harness.wait_for(
        automation,
        "const context=document.querySelector('[data-testid=reference-picker-context]');"
        f"return context.textContent.includes({json.dumps(quota_name)}) && "
        "context.textContent.includes('首帧图生视频')",
        "reference picker target context",
    )
    harness.wait_for(
        automation,
        "return document.querySelector('[data-testid=reference-role-summary]')"
        ".textContent==='待补首帧'",
        "reference role slot context",
    )
    harness.wait_for(
        automation,
        "return document.querySelector('[data-testid=reference-quota-image]')"
        ".textContent.includes('剩余 1')",
        "reference remaining quota",
    )
    set_reference_search(automation, source_name)
    harness.wait_for(
        automation,
        f"return !!document.querySelector('[data-testid=reference-asset-{source_asset}]')",
        "reference search canvas match",
    )
    click(automation, "[data-testid=reference-tab-project]")
    harness.wait_for(
        automation,
        "return document.querySelector('[data-testid=reference-search-input]')"
        f".value==={json.dumps(source_name)}",
        "reference search retained across sources",
    )
    set_reference_search(automation, "不存在的参考")
    harness.wait_for(
        automation,
        "return !!document.querySelector('[data-testid=reference-filter-empty]') && "
        "document.querySelector('[data-testid=reference-filter-local]')"
        ".disabled===false",
        "reference filter empty actions",
    )
    click(automation, "[data-testid=reference-filter-clear]")
    harness.wait_for(
        automation,
        "return document.querySelector('[data-testid=reference-search-input]').value==='' && "
        "!document.querySelector('[data-testid=reference-filter-empty]')",
        "reference filter clear",
    )
    click(automation, "[data-testid=reference-tab-canvas]")
    set_reference_search(automation, "不存在的参考")
    harness.wait_for(
        automation,
        "return !!document.querySelector('[data-testid=reference-filter-empty]')",
        "reference canvas filter empty",
    )
    click(automation, "[data-testid=reference-filter-clear]")
    click(automation, "[data-testid=reference-tab-local]")
    harness.wait_for(
        automation,
        "return document.querySelector('.reference-local-upload small')"
        "?.textContent.trim()==='支持图片'",
        "quota local support hint",
    )
    assets_before_incompatible = automation.eval(
        f"return (await window.mygo.call("
        f"'Assets.ListProjectAssets',{json.dumps(project)})).length"
    )
    automation.eval(
        """
        const target=document.querySelector('.configuration-slots');
        const file=new File([new Uint8Array([0,1,2,3])],'incompatible.wav',{type:'audio/wav'});
        const data={types:['Files'],files:[file],dropEffect:'copy'};
        const event=new Event('drop',{bubbles:true,cancelable:true});
        Object.defineProperty(event,'dataTransfer',{value:data});
        target.dispatchEvent(event);
        return true
        """
    )
    harness.wait_for(
        automation,
        "return document.querySelector('.configuration-feedback')"
        ".textContent.includes('当前输入模式不接受该媒体类型')",
        "incompatible reference rejection",
    )
    assets_after_incompatible = automation.eval(
        f"return (await window.mygo.call("
        f"'Assets.ListProjectAssets',{json.dumps(project)})).length"
    )
    assert assets_after_incompatible == assets_before_incompatible
    click(automation, "[data-testid=reference-tab-canvas]")
    harness.wait_for(
        automation,
        f"return !!document.querySelector('[data-testid=reference-asset-{source_asset}]')",
        "quota source asset",
    )
    choose_picker_asset(automation, source_asset)
    wait_draft(
        automation,
        quota_video,
        lambda value: "value['references'].length==1",
        "quota first reference",
    )
    harness.wait_for(
        automation,
        "return !!document.querySelector('[aria-label=\\'图片参考 1/1\\']')",
        "quota first reference full",
    )
    assert_full_reference_picker(
        automation,
        project,
        quota_video,
        tab="canvas",
        candidate_id=source_asset,
        summary="首帧已满",
        rejection="该输入模式最多支持 1 个图片参考",
    )
    assets_before_quota_drop = automation.eval(
        f"return (await window.mygo.call("
        f"'Assets.ListProjectAssets',{json.dumps(project)})).length"
    )
    automation.eval(
        previous.file_event_script(
            "quota-second.png", 5, 2, ".configuration-slots"
        )
    )
    harness.wait_for(
        automation,
        "return document.querySelector('.configuration-feedback')"
        ".textContent.includes('该输入模式最多支持 1 个图片参考')",
        "quota blocks local drop",
    )
    assert len(get_draft(automation, quota_video)["references"]) == 1
    assets_after_quota_drop = automation.eval(
        f"return (await window.mygo.call("
        f"'Assets.ListProjectAssets',{json.dumps(project)})).length"
    )
    assert assets_after_quota_drop == assets_before_quota_drop

    wait_configuration_idle(automation)
    click_text(automation, ".configuration-mode-tabs button", "全能参考")
    wait_draft(
        automation,
        quota_video,
        lambda value: "value['input_mode']=='omni-reference' && "
        "value['references'][0]['role']=='reference'",
        "role remap omni mode",
    )
    wait_configuration_idle(automation)
    click_text(automation, ".configuration-mode-tabs button", "首帧图生视频")
    harness.wait_for(
        automation,
        "return (await window.mygo.call('Nodes.GetNodeDraft',"
        + json.dumps(quota_video)
        + ")).references[0].role==='first_frame'",
        "role remap persisted first frame",
    )

    click_text(automation, ".configuration-mode-tabs button", "首尾帧图生视频")
    wait_draft(
        automation,
        quota_video,
        lambda value: "value['input_mode']=='first-last-frame'",
        "quota first last mode",
    )
    open_reference_picker(automation)
    click(automation, "[data-testid=reference-tab-project]")
    harness.wait_for(
        automation,
        f"return !!document.querySelector('[data-testid=reference-asset-{replacement_asset}]')",
        "quota project asset",
    )
    choose_picker_asset(automation, replacement_asset)
    wait_draft(
        automation,
        quota_video,
        lambda value: "value['references'].length==2",
        "quota boundary reference",
    )
    harness.wait_for(
        automation,
        "const slots=[...document.querySelectorAll('.reference-slot-role-label')]"
        ".map(element=>element.textContent.trim());"
        "return !document.querySelector('[aria-label=\"参考素材 1 用途\"]') && "
        "!document.querySelector('[aria-label=\"参考素材 2 用途\"]') && "
        "JSON.stringify(slots)===JSON.stringify(['首帧','尾帧'])",
        "first last static roles",
    )
    ordered_draft = get_draft(automation, quota_video)
    first_frame_asset = ordered_draft["references"][0]["asset_id"]
    last_frame_asset = ordered_draft["references"][1]["asset_id"]
    assert first_frame_asset != last_frame_asset
    wait_configuration_idle(automation)
    drag_slot(automation, 1, 2)
    harness.wait_for(
        automation,
        "const value=await window.mygo.call('Nodes.GetNodeDraft',"
        + json.dumps(quota_video)
        + ");return value.references[0].role==='first_frame' && "
        "value.references[1].role==='last_frame' && "
        "value.references[0].asset_id===" + json.dumps(last_frame_asset)
        + " && value.references[1].asset_id===" + json.dumps(first_frame_asset),
        "first last drag swap",
    )
    harness.wait_for(
        automation,
        "return !document.querySelector('.reference-slot-drag-overlay')",
        "first last drag overlay clear",
    )
    wait_configuration_idle(automation)
    assert_full_reference_picker(
        automation,
        project,
        quota_video,
        tab="project",
        candidate_id=replacement_asset,
        summary="首尾帧已满",
        rejection="该输入模式最多支持 2 个图片参考",
    )
    close_config(automation)
    previous.node_context(automation, quota_video, "node-context-delete")
    harness.wait_for(
        automation,
        f"return !document.querySelector('[data-id=\"{quota_video}\"]')",
        "quota node cleanup",
    )

    scene_video = add_node_at(automation, "video", 528, 250)
    import_node_media(automation, scene_video, scene_video_path)
    harness.wait_for(
        automation,
        f"const video=document.querySelector('[data-id=\"{scene_video}\"] video');"
        "return video && video.paused && video.readyState>=1 && "
        f"!document.querySelector('[data-testid=video-scrubber-{scene_video}]')",
        "scene video paused",
    )
    open_config(automation, scene_video, (0.82, 0.18))
    click_text(automation, ".configuration-mode-tabs button", "全能参考")
    wait_draft(
        automation,
        scene_video,
        lambda value: "value['input_mode']=='omni-reference'",
        "scene reference mode",
    )
    open_reference_picker(automation)
    click(automation, "[data-testid=reference-tab-canvas]")
    harness.wait_for(
        automation,
        f"return !!document.querySelector("
        f"'[data-testid=reference-asset-{source_asset}]')",
        "scene reference asset",
    )
    choose_picker_asset(automation, source_asset)
    wait_draft(
        automation,
        scene_video,
        lambda value: "value['references'].length===1",
        "scene reference slot",
    )
    harness.wait_for(
        automation,
        "return document.querySelectorAll("
        "'.configuration-quota .quota-chip').length===3 && "
        "document.querySelectorAll('[data-slot-asset]').length===1",
        "scene configuration",
    )
    assert_configuration_shell(automation)
    assert_quota(automation, ["图片参考", "视频参考", "音频参考"])
    assert not automation.eval(
        "return !!document.querySelector('.configuration-feedback')"
    )
    harness.capture_scene(
        automation,
        window,
        "kurobako-scene-04-config-dock.png",
    )
    close_config(automation)
    previous.node_context(automation, scene_video, "node-context-delete")
    harness.wait_for(
        automation,
        f"return !document.querySelector('[data-id=\"{scene_video}\"]')",
        "scene node cleanup",
    )
    blank_reference = add_node(automation, "text")
    open_config(automation, video)

    click_text(automation, ".configuration-mode-tabs button", "文生视频")
    wait_draft(
        automation,
        video,
        lambda value: "value['input_mode']=='text-to-video'",
        "model switch text video mode",
    )
    select_option(automation, "[aria-label=时长]", "15 秒")
    wait_draft(
        automation,
        video,
        lambda value: "value['params']['duration']=='15'",
        "model stash duration",
    )
    wait_configuration_idle(automation)
    before_model_draft = get_draft(automation, video)
    before_model_switch = reference_signature(before_model_draft)
    h3_stash_key = (
        f"{before_model_draft['provider_id']}|"
        f"{before_model_draft['model_id']}"
    )
    select_option(automation, "[data-testid=configuration-model-trigger]", "MiniMax-Hailuo-02")
    wait_draft(
        automation,
        video,
        lambda value: "value['model_id']=='MiniMax-Hailuo-02' && "
        "value['params']['duration']=='6' && "
        f"value['param_stash'][{json.dumps(h3_stash_key)}]['duration']=="
        "'15'",
        "model switch",
    )
    harness.wait_for(
        automation,
        "return document.querySelector('.configuration-feedback')"
        "?.textContent.includes("
        "'的类型 image 与用途 reference 不兼容')",
        "model compatibility feedback",
    )
    assert reference_signature(get_draft(automation, video)) == before_model_switch
    select_option(automation, "[data-testid=configuration-model-trigger]", "MiniMax-H3")
    wait_draft(
        automation,
        video,
        lambda value: "value['model_id']=='MiniMax-H3'",
        "model restore",
    )
    restored_model_draft = get_draft(automation, video)
    assert restored_model_draft["params"].get("duration") == "15", (
        restored_model_draft
    )
    assert reference_signature(get_draft(automation, video)) == before_model_switch
    click_text(automation, ".configuration-mode-tabs button", "全能参考")
    wait_draft(
        automation,
        video,
        lambda value: "value['input_mode']=='omni-reference'",
        "generation reference mode",
    )
    references_before = len(get_draft(automation, video)["references"])
    references.connect(automation, blank_reference, video)
    wait_draft(
        automation,
        video,
        lambda value: f"value['references'].length==={references_before + 1} && "
        "value['references'].some(slot=>"
        "slot['kind']=='node_reference' && "
        f"slot['source_node_id']==={json.dumps(blank_reference)} && "
        "slot['role']=='reference')",
        "generation blank text reference",
    )
    harness.wait_for(
        automation,
        "return document.querySelectorAll('.configuration-text-pill').length===1 && "
        "document.querySelector('.configuration-text-pill')"
        "?.textContent.includes('文本节点')",
        "generation blank text slot",
    )

    select_option(automation, "[aria-label=时长]", "10 秒")
    wait_draft(
        automation,
        video,
        lambda value: "value['params']['duration']=='10'",
        "parameter save",
    )
    set_prompt(automation, "参数撤销后保留的提示词")
    wait_draft(
        automation,
        video,
        lambda value: "value['prompt']=='参数撤销后保留的提示词'",
        "prompt after parameter edit",
    )
    automation.eval(
        "document.querySelector('[data-testid=node-configuration-dock]').dispatchEvent("
        "new KeyboardEvent('keydown',{key:'z',ctrlKey:true,bubbles:true,cancelable:true}));return true"
    )
    wait_draft(
        automation,
        video,
        lambda value: "value['params']['duration']=='15' && "
        "value['prompt']=='参数撤销后保留的提示词'",
        "draft undo keeps prompt",
    )
    generation_key = "__ticket06BlankReferenceSubmit"
    observed = {"calls": []}
    install_mygo_interceptor(automation, generation_key)
    try:
        click(automation, "[aria-label=生成]")
        wait_for_generation_failure(automation, "generation submission with blank reference")
        observed = release_mygo_interceptor(automation, generation_key)
    finally:
        release_mygo_interceptor(automation, generation_key)
    methods = observed["calls"]
    assert "Nodes.ValidateNodeDraft" in methods, observed
    assert "Nodes.SubmitNodeTask" in methods, observed
    assert methods.index("Nodes.ValidateNodeDraft") < methods.index(
        "Nodes.SubmitNodeTask"
    ), observed
    click(automation, "[aria-label=断开文本引用]")
    wait_draft(
        automation,
        video,
        lambda value: f"value['references'].length==={references_before} && "
        f"value['references'].every(slot=>"
        f"slot['source_node_id']!=={json.dumps(blank_reference)})",
        "generation blank text cleanup",
    )
    select_option(automation, "[aria-label=时长]", "15 秒")
    wait_draft(
        automation,
        video,
        lambda value: "value['params']['duration']=='15'",
        "long duration save",
    )
    select_option(automation, "[aria-label=分辨率]", "2K")
    wait_draft(
        automation,
        video,
        lambda value: "value['params']['resolution']=='2K'",
        "constrained resolution save",
    )
    assert automation.eval(
        "return document.querySelector('[aria-label=时长]')"
        ".textContent.includes('15 秒')"
    )
    click(automation, "[aria-label=生成]")
    harness.wait_for(
        automation,
        "return document.querySelector('.configuration-feedback')"
        ".textContent.includes('2K 分辨率下时长仅支持 5、8、10 秒')",
        "constrained duration submit gate",
    )
    assert not automation.eval(
        "return document.querySelector('.configuration-notice')"
        "?.textContent.includes('生成任务执行将在下一阶段接入')"
    )
    close_config(automation)

    references.real_click(automation, f'[data-id="{video}"] .node-main-card')
    automation.eval(
        "document.querySelector('[data-testid=toolbar-library]').focus();"
        "window.dispatchEvent(new KeyboardEvent('keydown',{key:'Escape',bubbles:true,cancelable:true}));"
        "return true"
    )
    time.sleep(0.35)
    assert not automation.eval(
        "return !!document.querySelector('[data-testid=node-configuration-dock]')"
    )

    open_config(automation, video)
    automation.eval(
        "document.querySelector('[data-testid=toolbar-library]').focus();"
        "window.dispatchEvent(new KeyboardEvent('keydown',{key:'Escape',bubbles:true,cancelable:true}));"
        "return true"
    )
    harness.wait_for(
        automation,
        "return !document.querySelector('[data-testid=node-configuration-dock]')",
        "escape outside canvas closes configuration",
    )

    open_config(automation, text)
    harness.wait_for(
        automation,
        "return document.querySelector('[data-testid=configuration-model-trigger]')?.textContent.includes('MiniMax-M3.1-Flash')",
        "text model",
    )
    set_prompt(automation, "扩写第三镜")
    wait_draft(
        automation,
        text,
        lambda value: "value['model_id']=='MiniMax-M3.1-Flash' && value['prompt']=='扩写第三镜'",
        "text draft",
    )
    close_config(automation)

    switched = add_node(automation, "audio")
    open_config(automation, switched)
    set_prompt(automation, "旧音频草稿")
    wait_draft(
        automation,
        switched,
        lambda value: "value['model_id']=='speech-2.8-turbo' && value['prompt']=='旧音频草稿'",
        "previous type draft",
    )
    select_option(automation, "[aria-label=节点类型]", "文本")
    harness.wait_for(
        automation,
        f"return (await window.mygo.call('Nodes.GetNode',{json.dumps(switched)})).type==='text'",
        "node type switch",
    )
    harness.wait_for(
        automation,
        f"return (await window.mygo.call('Nodes.GetNodeDraft',{json.dumps(switched)})).model_id==='MiniMax-M3.1-Flash'",
        "switched text draft",
    )
    automation.eval(
        "document.querySelector('[data-testid=node-configuration-dock]').dispatchEvent("
        "new KeyboardEvent('keydown',{key:'z',ctrlKey:true,bubbles:true,cancelable:true}));return true"
    )
    time.sleep(0.35)
    switched_draft = get_draft(automation, switched)
    assert switched_draft["model_id"] == "MiniMax-M3.1-Flash", switched_draft
    assert switched_draft["prompt"] == "", switched_draft
    close_config(automation)
    open_config(automation, switched)
    previous.node_context(automation, switched, "node-context-delete")
    harness.wait_for(
        automation,
        f"return !document.querySelector('[data-id=\"{switched}\"]') && "
        "!document.querySelector('[data-testid=node-configuration-dock]')",
        "configuration target deletion",
    )
    time.sleep(0.3)
    assert not automation.eval(
        "return !!document.querySelector('.canvas-error')"
    ), "deleting the configured node left a canvas error"

    before_source_change = independent_assets(get_draft(automation, video))
    replacement_asset_id = import_node_media(automation, image, replacement)
    assert replacement_asset_id != source_asset
    source_changed = get_draft(automation, video)
    assert independent_assets(source_changed) == before_source_change
    open_config(automation, image)
    previous.node_context(automation, image, "node-context-delete")
    harness.wait_for(
        automation,
        f"return !document.querySelector('[data-id=\"{image}\"]') && "
        "!document.querySelector('[data-testid=node-configuration-dock]')",
        "source node deletion",
    )
    time.sleep(0.3)
    assert not automation.eval(
        "return !!document.querySelector('.canvas-error')"
    ), "deleting a referenced node left a canvas error"
    after_source_delete = get_draft(automation, video)
    assert independent_assets(after_source_delete) == before_source_change
    assert all(
        slot["kind"] != "node_reference"
        for slot in after_source_delete["references"]
    )

    open_config(automation, video)
    harness.wait_for(
        automation,
        f"return document.querySelectorAll('[data-slot-asset]').length==={len(before_source_change)}",
        "independent slots after source removal",
    )
    close_config(automation)
    automation.eval("await window.kurobakoFlushPending();return true")
    expected = get_draft(automation, video)
    automation.eval(
        "document.querySelector('[data-testid=back-to-projects]').click();return true"
    )
    harness.wait_for(
        automation,
        "return !!document.querySelector('[data-testid^=project-card-]')",
        "project close",
    )
    automation.eval(
        f"document.querySelector('[data-testid=open-project-{project}]').click();return true"
    )
    harness.wait_for(
        automation, "return !!document.querySelector('.ticket-canvas')", "project reopen"
    )
    actual = get_draft(automation, video)
    for field in ("prompt", "model_id", "input_mode", "params"):
        assert actual[field] == expected[field], (field, actual[field], expected[field])
    for field in ("kind", "source_node_id", "asset_id", "role"):
        assert [slot.get(field) for slot in actual["references"]] == [
            slot.get(field) for slot in expected["references"]
        ], field

    stub = MediaStub()
    stub_thread = threading.Thread(
        target=stub.serve_forever,
        daemon=True,
    )
    stub_thread.start()
    try:
        discovery = verify_provider_manager_and_discovery(
            automation,
            stub,
        )
        verify_async_draft_timing_baselines(automation)
        verify_save_gates(
            automation,
            _pid,
            project,
            source_asset,
            replacement,
        )
        verify_two_stage_submit_baselines(automation, project)
        verify_mixed_reference_stability(
            automation,
            project,
            source_asset,
            replacement,
        )
        verify_rejected_upload_cleanup(automation, project)
        verify_concurrent_upload_quota(automation, project)
        verify_empty_reference_draft_visibility(automation)
        verify_empty_reference_submit_gate(automation)
        verify_provider_task_lock(
            automation,
            _pid,
            project,
            media_provider_id,
            video,
        )
        verify_footer_width(
            automation,
            discovery["provider"],
            discovery["manual_model"],
            discovery["long_media_provider_id"],
        )
        verify_voice_options(automation, stub)
    finally:
        if stub_thread.is_alive():
            stub.shutdown()
            stub.server_close()

    open_config(automation, video)
    harness.wait_for(
        automation,
        "return document.querySelectorAll('[data-slot-asset]').length>0",
        "restored configuration slots",
    )
    capture = automation.call("capture", {"window": window})
    Path(screenshot).parent.mkdir(parents=True, exist_ok=True)
    Path(screenshot).write_bytes(base64.b64decode(capture["png"]))
    # 输入法已确认、编辑器的收尾微任务尚未运行时，请求桌面保存
    expected["prompt"] += "退出前确认"
    saved_prompt = automation.eval(
        f"""
        const input = document.querySelector('.configuration-prompt-input');
        input.focus();
        input.dispatchEvent(new CompositionEvent('compositionstart', {{bubbles: true}}));
        input.editor.commands.insertContentAt(input.editor.state.doc.content.size - 1, '退出前确认');
        input.dispatchEvent(new CompositionEvent('compositionend', {{bubbles: true, data: '退出前确认'}}));
        await window.kurobakoFlushPending();
        return (await window.mygo.call('Nodes.GetNodeDraft', {json.dumps(video)})).prompt;
        """
    )
    assert saved_prompt == expected["prompt"], (saved_prompt, expected["prompt"])
    automation.menu("文件", "退出 Kurobako")
    return project, video, expected


def restart(automation, project, target, expected):
    harness.wait_for(
        automation,
        f"return !!document.querySelector('[data-testid=project-card-{project}]')",
        "restart",
    )
    automation.eval(
        f"document.querySelector('[data-testid=open-project-{project}]').click();return true"
    )
    harness.wait_for(
        automation, "return !!document.querySelector('.ticket-canvas')", "project reopen"
    )
    actual = get_draft(automation, target)
    for field in ("prompt", "model_id", "input_mode", "params"):
        assert actual[field] == expected[field], (field, actual[field], expected[field])
    for field in ("kind", "source_node_id", "asset_id", "role"):
        assert [slot.get(field) for slot in actual["references"]] == [
            slot.get(field) for slot in expected["references"]
        ], field
    automation.menu("文件", "退出 Kurobako")


def short_footer_flow(automation, _window, _pid):
    harness.create_project(automation, "Ticket 06 short footer")
    provider_id = ensure_minimax_provider(automation)
    metrics = verify_media_footer(automation, provider_id)
    if os.environ.get("KUROBAKO_E2E_EXPECT_860X560") == "1":
        assert metrics["viewportWidth"] == 860, metrics
        assert metrics["viewportHeight"] == 560, metrics
    automation.eval("await window.kurobakoFlushPending();return true")
    automation.menu("文件", "退出 Kurobako")


def run_short_footer(app, headed):
    with harness.short_temp_dir("kb-footer-") as temp:
        root = Path(temp)
        socket_path = str(root / "automation.sock")
        config_home = root / "config"
        config_home.mkdir()
        data_home = root / "data"
        data_home.mkdir()
        env = os.environ.copy()
        env.update(
            {
                "MYGO_AUTOMATION": socket_path,
                "XDG_CONFIG_HOME": str(config_home),
                "XDG_DATA_HOME": str(data_home),
                "KUROBAKO_LOOPBACK_ONLY": "1",
            }
        )
        with harness.isolated_session_bus(root, env):
            with harness.status_notifier_watcher(root, env):
                with harness.isolated_display(root, env, headed):
                    env["KUROBAKO_E2E_CONTENT_SIZE"] = "860x560"
                    if not headed:
                        env["KUROBAKO_E2E_EXPECT_860X560"] = "1"
                    harness.launch_and_run(
                        Path(app),
                        env,
                        socket_path,
                        root / "short-footer.log",
                        short_footer_flow,
                    )


if __name__ == "__main__":
    raise SystemExit(
        harness.main(
            "ticket06",
            flow,
            restart,
            after_run=run_short_footer,
        )
    )
