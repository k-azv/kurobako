"""真实桌面验证 Shift 批量改接整束输出连线、隐藏态回显、@ 引用同步与一步双向撤销重做"""

from __future__ import annotations

import json
import os
from pathlib import Path
import time
from typing import Any

from . import dom, providers
from .harness import Automation, SuiteContext, isolated_desktop, launch_and_run, make_app_env, wait_for
from .media_fixtures import write_png
from .remote_desktop import KEY_LEFTSHIFT, KEY_Z, RemoteDesktopSession

TRIGGER = "[data-testid=canvas-connection-visibility-trigger]"
MENU = "[data-testid=canvas-connection-visibility-menu]"
ALL_ITEM = "[data-testid=canvas-connection-visibility-all]"
HIDDEN_ITEM = "[data-testid=canvas-connection-visibility-hidden]"
PROMPT_INPUT = "[data-testid=configuration-prompt-input]"
DOCK = "[data-testid=node-configuration-dock]"


def _ensure_keyboard_focus(automation: Automation, rd: RemoteDesktopSession) -> None:
    for _ in range(3):
        if automation.eval("return document.hasFocus();"):
            return
        rd.press_tab()
        time.sleep(0.2)
    raise AssertionError("page never gained keyboard focus")


def _select_visibility(
    automation: Automation, rd: RemoteDesktopSession, item: str, label: str
) -> None:
    rd.click_selector(automation, TRIGGER)
    dom.wait_selector(automation, MENU, "rewire visibility menu", visible=True)
    rd.click_selector(automation, item)
    dom.wait_selector(automation, MENU, "rewire visibility menu close", absent=True)
    wait_for(
        automation,
        f"return document.querySelector({json.dumps(TRIGGER)})?.getAttribute('aria-label')==={json.dumps(label)};",
        f"rewire visibility {label}",
    )


def _center(automation: Automation, selector: str) -> tuple[float, float]:
    rect = automation.eval(
        f"const r=document.querySelector({json.dumps(selector)})?.getBoundingClientRect();"
        f"if(!r)throw new Error('missing '+{json.dumps(selector)});"
        "return {x:r.left+r.width/2,y:r.top+r.height/2};"
    )
    return float(rect["x"]), float(rect["y"])


def _glide(
    automation: Automation,
    rd: RemoteDesktopSession,
    start: tuple[float, float],
    end: tuple[float, float],
    *,
    steps: int = 10,
) -> None:
    for step in range(1, steps + 1):
        fraction = step / steps
        rd.move_pointer(
            automation,
            start[0] + (end[0] - start[0]) * fraction,
            start[1] + (end[1] - start[1]) * fraction,
        )
        time.sleep(0.02)
    time.sleep(0.08)


def _arrange_fixture(
    automation: Automation, project: str, src_a: str, src_b: str, dst_1: str, dst_2: str
) -> None:
    placements = [
        {"id": src_a, "x": 120, "y": 140, "z_index": 10},
        {"id": src_b, "x": 120, "y": 420, "z_index": 11},
        {"id": dst_1, "x": 640, "y": 120, "z_index": 12},
        {"id": dst_2, "x": 640, "y": 420, "z_index": 13},
    ]
    dom.mygo_call(automation, "Projects.UpdateNodePositions", project, placements)
    dom.flush_pending(automation)
    for item in placements:
        nid, x, y = item["id"], item["x"], item["y"]
        wait_for(
            automation,
            f"const m=new DOMMatrixReadOnly(getComputedStyle(document.querySelector('[data-id=\"{nid}\"]')).transform);"
            f"return Math.abs(m.m41-{x})<0.5&&Math.abs(m.m42-{y})<0.5;",
            f"rewire fixture layout {nid}",
        )
    dom.click(automation, "[data-testid=zoom-level]")
    wait_for(
        automation,
        "return Math.abs(Number(document.querySelector('[data-testid=\"workspace\"]').dataset.viewportZoom)-1)<0.01;",
        "rewire zoom 100%",
    )
    time.sleep(0.2)


def _install_echo_probe(automation: Automation, edge_ids: list[str]) -> None:
    automation.eval(
        f"const ids={json.dumps(edge_ids)};"
        "const probe={edges:Object.fromEntries(ids.map(id=>[id,{seen:null,fadingAt:null,gone:null}]))};"
        "const check=()=>{for(const id of ids){const p=probe.edges[id];"
        "const el=document.querySelector('.react-flow__edge[data-id=\"'+id+'\"]');"
        "if(el){const recent=el.classList.contains('is-recently-created'),"
        "fading=el.classList.contains('is-recently-created-fading');"
        "if(recent||fading){if(p.seen===null)p.seen=performance.now();"
        "if(fading&&p.fadingAt===null)p.fadingAt=performance.now();}}"
        "else if(p.seen!==null&&p.gone===null){p.gone=performance.now();}}};"
        "const mo=new MutationObserver(check);"
        "window.__rewireEchoProbe={probe,mo};"
        "mo.observe(document.body,{subtree:true,childList:true,attributes:true,attributeFilter:['class']});"
        "check();return true;"
    )


def _wait_echo_probe_gone(automation: Automation, edge_ids: list[str], label: str) -> dict[str, Any]:
    cond = (
        "const s=window.__rewireEchoProbe;return !!s&&"
        + "&&".join(
            f"s.probe.edges[{json.dumps(edge_id)}].gone!==null" for edge_id in edge_ids
        )
        + ";"
    )
    wait_for(automation, cond, label, timeout=4.5, interval=0.03)
    probe = automation.eval(
        "const s=window.__rewireEchoProbe;if(!s)return null;s.mo.disconnect();"
        "delete window.__rewireEchoProbe;return s.probe;"
    )
    assert probe is not None, label
    return probe


def _wait_prompt_pill(
    automation: Automation, expected_slot_id: str, expected_label: str, label: str
) -> None:
    wait_for(
        automation,
        "const pill=document.querySelector('[data-testid=prompt-ref-pill]');"
        f"return Boolean(pill)&&pill.dataset.valid==='true'&&pill.dataset.slotId==={json.dumps(expected_slot_id)}"
        f"&&((pill.textContent??'').includes({json.dumps(expected_label)}));",
        label,
    )


def _run_canvas_rewire_flow(automation: Automation, temp_path: Path, env: dict[str, str]) -> None:
    project = dom.create_project(automation, f"Canvas Rewire {time.strftime('%H%M%S')}")
    dom.wait_selector(automation, "[data-testid=toolbar-add]", "canvas toolbar ready")
    provider_id = providers.ensure_minimax_provider(
        automation,
        base_url="http://127.0.0.1:1",
        name="Rewire MiniMax",
        models=("MiniMax-H3", "image-01"),
    )

    src_a = dom.add_node(automation, "image")
    src_b = dom.add_node(automation, "image")
    dst_1 = dom.add_node(automation, "video")
    dst_2 = dom.add_node(automation, "image")
    img_a = write_png(temp_path / "role-a.png", 320, 180, (72, 130, 188))
    img_b = write_png(temp_path / "role-b.png", 320, 180, (188, 120, 72))
    dom.import_node_media(automation, src_a, img_a)
    dom.import_node_media(automation, src_b, img_b)
    dom.rename_node(automation, src_a, "旧角色图")
    dom.rename_node(automation, src_b, "新角色图")
    _arrange_fixture(automation, project, src_a, src_b, dst_1, dst_2)

    dom.connect_nodes(automation, src_a, dst_1)
    dom.connect_nodes(automation, src_a, dst_2)
    dom.wait_edges_and_refs(automation, 2, {dst_1: 1, dst_2: 1}, check_config=False)

    # 下游视频节点挂载模型并在提示词中插入指向旧角色图的 @ 行内引用
    dom.open_config(automation, dst_1)
    dom.choose_model(automation, provider_id, "MiniMax-H3")
    dom.wait_config(
        automation,
        dst_1,
        lambda cfg: bool((cfg.get("reference_admission") or {}).get("ready")),
        "rewire target reference admission ready",
    )
    wait_for(
        automation,
        f"const el=document.querySelector({json.dumps(PROMPT_INPUT)});"
        "return Boolean(el?.editor?.isEditable)&&el.getAttribute('aria-disabled')==='false';",
        "rewire prompt editable",
    )
    automation.eval(
        f"const ed=document.querySelector({json.dumps(PROMPT_INPUT)})?.editor;"
        "if(!ed||!ed.isEditable)throw new Error('prompt editor unavailable');"
        "ed.commands.focus('end');ed.commands.insertContent('镜头 @旧角色图');"
        "return true;"
    )
    dom.wait_selector(automation, "[data-testid=prompt-mention-menu]", "rewire mention menu")
    dom.wait_selector(automation, "[data-testid=prompt-mention-item]", "rewire mounted ref item")
    dom.prompt_editor_key(automation, "Enter")
    dom.wait_selector(automation, "[data-testid=prompt-mention-menu]", "rewire mention menu close", absent=True)
    wait_for(
        automation,
        "const pill=document.querySelector('[data-testid=prompt-ref-pill]');"
        "return Boolean(pill)&&pill.dataset.valid==='true'&&Boolean(pill.dataset.slotId);",
        "rewire baseline inline pill",
    )
    pills = dom.prompt_pills(automation)
    assert len(pills) == 1 and pills[0]["label"] == "旧角色图" and pills[0]["valid"], pills
    slot_id = pills[0]["slotID"]
    dom.close_config(automation)
    dom.flush_pending(automation)
    dom.wait_config(
        automation,
        dst_1,
        lambda cfg: any(tok.get("slot_id") == slot_id for tok in dom.config_prompt_refs(cfg)),
        "rewire baseline prompt saved",
    )
    old_edges = sorted([f"{src_a}->{dst_1}", f"{src_a}->{dst_2}"])
    new_edges = sorted([f"{src_b}->{dst_1}", f"{src_b}->{dst_2}"])

    with RemoteDesktopSession(env) as rd:
        _ensure_keyboard_focus(automation, rd)
        rd.click_point(automation, 1040.0, 320.0)
        wait_for(
            automation,
            "return document.querySelectorAll('.react-flow__node.selected').length===0;",
            "rewire selection cleared",
        )
        _select_visibility(automation, rd, HIDDEN_ITEM, "连线显示：全部隐藏")
        wait_for(automation, "return document.querySelectorAll('.react-flow__edge').length===0;", "rewire hidden baseline")

        start = _center(automation, f'[data-id="{src_a}"] .react-flow__handle.source')
        mid = (420.0, 300.0)
        end = _center(automation, f'[data-id="{src_b}"] .node-main-card')
        _install_echo_probe(automation, new_edges)

        rd.move_pointer(automation, start[0], start[1])
        rd.key_down(KEY_LEFTSHIFT)
        shift_down = True
        pointer_down = False
        try:
            time.sleep(0.08)
            rd.pointer_down()
            pointer_down = True
            _glide(automation, rd, start, mid, steps=8)
            # 拖拽途中松开 Shift 仍须保持批量改接态
            rd.key_up(KEY_LEFTSHIFT)
            shift_down = False

            wait_for(
                automation,
                "return Boolean(document.querySelector('[data-testid=canvas-rewire-wire]'));",
                "rewire overlay visible after mid-drag Shift release",
            )
            assert automation.eval(
                "return document.querySelector('[data-testid=canvas-rewire-pill]')?.textContent?.trim();"
            ) == "2"
            for edge_id in old_edges:
                state = automation.eval(
                    f"const el=document.querySelector('.react-flow__edge[data-id=\"{edge_id}\"]');"
                    "if(!el)return null;"
                    "return {feedback:el.classList.contains('is-connection-feedback'),"
                    "dimmed:el.classList.contains('is-rewire-source-dimmed'),"
                    "pe:getComputedStyle(el).pointerEvents};"
                )
                assert state == {"feedback": True, "dimmed": True, "pe": "none"}, (edge_id, state)

            _glide(automation, rd, mid, end, steps=10)
            wait_for(
                automation,
                f"return document.querySelector('[data-id=\"{src_b}\"] .node-main-card')?.dataset.connectionTarget==='true'"
                f"&&document.querySelector('[data-id=\"{src_b}\"] .react-flow__handle.source')?.dataset.connectionSnap==='true'"
                "&&document.querySelector('[data-testid=canvas-rewire-pill]')?.dataset.snap==='true';",
                "rewire target snap highlight",
            )
            assert automation.eval(
                "return document.querySelector('[data-testid=canvas-rewire-pill]')?.textContent?.trim();"
            ) == "2"
            assert dom.count(automation, "[data-testid=canvas-rewire-wire-path]") == 2
            rd.pointer_up()
            pointer_down = False
        finally:
            if pointer_down:
                rd.pointer_up()
            if shift_down:
                rd.key_up(KEY_LEFTSHIFT)

        probe = _wait_echo_probe_gone(automation, new_edges, "rewire hidden multi-target echo retracted")
        for edge_id in new_edges:
            entry = probe["edges"][edge_id]
            assert entry["seen"] is not None and entry["fadingAt"] is not None and entry["gone"] is not None, (
                edge_id,
                entry,
            )
            assert 1000 <= float(entry["fadingAt"]) - float(entry["seen"]) <= 1800, (edge_id, entry)
            assert 80 <= float(entry["gone"]) - float(entry["fadingAt"]) <= 600, (edge_id, entry)
        wait_for(
            automation,
            "return document.querySelectorAll('.react-flow__edge').length===0;",
            "rewire edges hidden again after echo",
        )

        # 切回全部显示核验真实连线、@ 引用名称同步与原槽位身份保留
        _select_visibility(automation, rd, ALL_ITEM, "连线显示：全部显示")
        wait_for(
            automation,
            f"return JSON.stringify([...document.querySelectorAll('.react-flow__edge')].map(e=>e.dataset.id).sort())==={json.dumps(json.dumps(new_edges, separators=(',', ':')))};",
            "rewired edges visible in all mode",
        )
        assert dom.count(automation, ".react-flow__edge.is-connection-feedback") == 0
        assert dom.count(automation, ".react-flow__edge.is-recently-created") == 0

        dom.open_config(automation, dst_1)
        _wait_prompt_pill(automation, slot_id, "新角色图", "rewire @ pill synced to new source")

        # 聚焦面板非文本外框，执行一步 Ctrl+Z 撤销与一步 Ctrl+Shift+Z 重做完整收敛
        automation.eval(f"document.querySelector({json.dumps(DOCK)})?.focus();return true;")
        rd.press_keycode(KEY_Z, ctrl=True)
        wait_for(
            automation,
            f"return JSON.stringify([...document.querySelectorAll('.react-flow__edge')].map(e=>e.dataset.id).sort())==={json.dumps(json.dumps(old_edges, separators=(',', ':')))};",
            "rewire undo restores old edges",
        )
        _wait_prompt_pill(automation, slot_id, "旧角色图", "rewire undo restores @ pill name")
        wait_for(
            automation,
            "const text=document.querySelector('[data-testid=canvas-notice]')?.textContent??'';"
            "return text.includes('旧角色图')&&text.includes('批量改接连线');",
            "rewire undo notice",
        )

        rd.press_keycode(KEY_Z, ctrl=True, shift=True)
        wait_for(
            automation,
            f"return JSON.stringify([...document.querySelectorAll('.react-flow__edge')].map(e=>e.dataset.id).sort())==={json.dumps(json.dumps(new_edges, separators=(',', ':')))};",
            "rewire redo restores new edges",
        )
        _wait_prompt_pill(automation, slot_id, "新角色图", "rewire redo restores @ pill name")
        wait_for(
            automation,
            "const text=document.querySelector('[data-testid=canvas-notice]')?.textContent??'';"
            "return text.includes('新角色图')&&text.includes('批量改接连线');",
            "rewire redo notice",
        )
        dom.flush_pending(automation)
        automation.menu("文件", "退出 Kurobako")


def verify_canvas_rewire(ctx: SuiteContext) -> None:
    with ctx.make_temp_dir(prefix="kb-canvas-rewire-") as temp:
        temp_path = Path(temp)
        socket_path = temp_path / "automation.sock"
        env = make_app_env(
            os.environ.copy(),
            temp_path / "config",
            temp_path / "data",
            socket_path,
            extra=ctx.extra_env,
        )
        with isolated_desktop(temp_path, env, content_size="1280x860"):
            launch_and_run(
                ctx.app,
                env,
                socket_path,
                temp_path / "canvas-rewire.log",
                lambda automation, _w, _p: _run_canvas_rewire_flow(automation, temp_path, env),
            )
