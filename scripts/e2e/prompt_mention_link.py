"""真实桌面验证 @ 提示词搜索建连、隐藏态回显、局部撤销与项目级双向撤销/重做闭环"""

from __future__ import annotations

import json
import os
from pathlib import Path
import time
from typing import Any

from . import dom, providers
from .harness import Automation, SuiteContext, isolated_desktop, launch_and_run, make_app_env, wait_for
from .media_fixtures import write_png
from .remote_desktop import KEY_Z, RemoteDesktopSession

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


def _select_visibility(automation: Automation, rd: RemoteDesktopSession, item: str, label: str) -> None:
    rd.click_selector(automation, TRIGGER)
    dom.wait_selector(automation, MENU, "connection visibility menu", visible=True)
    rd.click_selector(automation, item)
    dom.wait_selector(automation, MENU, "connection visibility menu close", absent=True)
    wait_for(
        automation,
        f"return document.querySelector({json.dumps(TRIGGER)})?.getAttribute('aria-label')==={json.dumps(label)};",
        f"connection visibility {label}",
    )


def _arrange_pair(automation: Automation, project: str, source_id: str, target_id: str) -> None:
    dom.mygo_call(
        automation,
        "Projects.UpdateNodePositions",
        project,
        [
            {"id": source_id, "x": 140, "y": 160, "z_index": 10},
            {"id": target_id, "x": 560, "y": 160, "z_index": 11},
        ],
    )
    dom.flush_pending(automation)
    for node_id, x, y in ((source_id, 140, 160), (target_id, 560, 160)):
        wait_for(
            automation,
            f"const m=new DOMMatrixReadOnly(getComputedStyle(document.querySelector('[data-id=\"{node_id}\"]')).transform);"
            f"return Math.abs(m.m41-{x})<0.5&&Math.abs(m.m42-{y})<0.5;",
            f"mention link node layout {node_id}",
        )
    dom.click(automation, "[data-testid=zoom-level]")
    wait_for(
        automation,
        "return Math.abs(Number(document.querySelector('[data-testid=\"workspace\"]').dataset.viewportZoom)-1)<0.01;",
        "mention link zoom 100%",
    )
    time.sleep(0.2)


def _install_edge_probe(automation: Automation, edge_id: str) -> None:
    automation.eval(
        f"const id={json.dumps(edge_id)};"
        "const probe={seen:null,fadingAt:null,gone:null};"
        "const check=()=>{const el=document.querySelector('.react-flow__edge[data-id=\"'+id+'\"]');"
        "if(el){const recent=el.classList.contains('is-recently-created'),"
        "fading=el.classList.contains('is-recently-created-fading');"
        "if(recent||fading){if(probe.seen===null)probe.seen=performance.now();"
        "if(fading&&probe.fadingAt===null)probe.fadingAt=performance.now();}}"
        "else if(probe.seen!==null&&probe.gone===null){probe.gone=performance.now();}};"
        "const mo=new MutationObserver(check);"
        "window.__mentionEdgeProbe={probe,mo};"
        "mo.observe(document.body,{subtree:true,childList:true,attributes:true,attributeFilter:['class']});"
        "check();return true;"
    )


def _wait_edge_probe_gone(automation: Automation, label: str) -> dict[str, Any]:
    wait_for(
        automation,
        "const s=window.__mentionEdgeProbe;return !!s&&s.probe.gone!==null;",
        label,
        timeout=4.0,
        interval=0.03,
    )
    probe = automation.eval(
        "const s=window.__mentionEdgeProbe;if(!s)return null;s.mo.disconnect();"
        "delete window.__mentionEdgeProbe;return s.probe;"
    )
    assert probe is not None, label
    return probe


def _wait_prompt_ready(automation: Automation, expected_text: str, label: str) -> None:
    wait_for(
        automation,
        f"const el=document.querySelector({json.dumps(PROMPT_INPUT)});"
        "return Boolean(el?.editor?.isEditable)&&el.getAttribute('aria-disabled')==='false';",
        f"{label} editable",
    )
    wait_for(
        automation,
        f"const ed=document.querySelector({json.dumps(PROMPT_INPUT)})?.editor;"
        f"return Boolean(ed)&&ed.state.doc.textContent==={json.dumps(expected_text)};",
        label,
    )


def _run_prompt_mention_link_flow(automation: Automation, temp_path: Path, env: dict[str, str]) -> None:
    project = dom.create_project(automation, f"Prompt Mention Link {time.strftime('%H%M%S')}")
    dom.wait_selector(automation, "[data-testid=toolbar-add]", "canvas toolbar ready")
    provider_id = providers.ensure_minimax_provider(
        automation,
        base_url="http://127.0.0.1:1",
        name="Mention Link MiniMax",
        models=("MiniMax-H3", "image-01"),
    )

    source_id = dom.add_node(automation, "image")
    sample = write_png(temp_path / "hero-ref.png", 320, 180, (92, 148, 196))
    dom.import_node_media(automation, source_id, sample)
    dom.rename_node(automation, source_id, "雨夜主角")
    target_id = dom.add_node(automation, "video")
    _arrange_pair(automation, project, source_id, target_id)

    dom.open_config(automation, target_id)
    dom.choose_model(automation, provider_id, "MiniMax-H3")
    dom.wait_config(
        automation,
        target_id,
        lambda cfg: bool((cfg.get("reference_admission") or {}).get("ready")),
        "target reference admission ready",
    )
    dom.set_prompt(automation, "开场")
    dom.wait_config(automation, target_id, lambda cfg: dom.config_prompt_text(cfg) == "开场", "baseline prompt")
    dom.close_config(automation)
    dom.flush_pending(automation)
    undo_base = dom.mygo_call(automation, "Undo.State", project)
    edge_id = f"{source_id}->{target_id}"

    with RemoteDesktopSession(env) as rd:
        _ensure_keyboard_focus(automation, rd)
        _select_visibility(automation, rd, HIDDEN_ITEM, "连线显示：全部隐藏")
        wait_for(automation, "return document.querySelectorAll('.react-flow__edge').length===0;", "hidden edges")

        dom.open_config(automation, target_id)
        _wait_prompt_ready(automation, "开场", "baseline prompt reopened")
        viewport_before = dom.read_viewport(automation)
        _install_edge_probe(automation, edge_id)

        automation.eval(
            f"const ed=document.querySelector({json.dumps(PROMPT_INPUT)})?.editor;"
            "if(!ed||!ed.isEditable)throw new Error('prompt editor unavailable');"
            "ed.commands.focus('end');ed.commands.insertContent(' @雨夜主角');return true;"
        )
        candidate_sel = f'[data-testid=prompt-mention-item][data-source=canvas_node][data-node-id="{source_id}"]'
        dom.wait_selector(automation, "[data-testid=prompt-mention-group-canvas]", "canvas mention group")
        dom.wait_selector(automation, candidate_sel, "unlinked canvas node candidate")
        dom.prompt_editor_key(automation, "Enter")
        dom.wait_selector(automation, "[data-testid=prompt-mention-menu]", "mention menu closed", absent=True)

        wait_for(
            automation,
            "const pill=document.querySelector('[data-testid=prompt-ref-pill]');"
            "return Boolean(pill)&&pill.dataset.valid==='true'&&Boolean(pill.dataset.slotId);",
            "valid inline pill inserted",
        )
        pills = dom.prompt_pills(automation)
        assert len(pills) == 1 and pills[0]["label"] == "雨夜主角" and pills[0]["valid"], pills
        slot_id = pills[0]["slotID"]
        assert automation.eval(
            f"return Boolean(document.querySelector({json.dumps(PROMPT_INPUT)})?.contains(document.activeElement));"
        ), "prompt editor must retain focus after @ linking"
        assert dom.exists(automation, f'{DOCK}[data-node-id="{target_id}"]'), "dock must stay open"
        dom.assert_viewport(dom.read_viewport(automation), viewport_before, "camera must stay still on @ link")

        probe = _wait_edge_probe_gone(automation, "mention hidden reveal retracted")
        assert probe["seen"] is not None and probe["fadingAt"] is not None and probe["gone"] is not None, probe
        assert 1000 <= float(probe["fadingAt"]) - float(probe["seen"]) <= 1800, probe
        assert 80 <= float(probe["gone"]) - float(probe["fadingAt"]) <= 600, probe
        wait_for(automation, "return document.querySelectorAll('.react-flow__edge').length===0;", "hidden again after reveal")

        # 切回全部显示核验真实画布连线立即可见可交互（切换按钮失焦会结算会话 edit_config）
        _select_visibility(automation, rd, ALL_ITEM, "连线显示：全部显示")
        wait_for(
            automation,
            f"const el=document.querySelector('.react-flow__edge[data-id=\"{edge_id}\"]');"
            "return Boolean(el)&&!el.classList.contains('is-connection-feedback')&&!el.classList.contains('is-recently-created');",
            "real edge visible in all mode",
        )
        wait_for(
            automation,
            f"const s=await window.mygo.call('Undo.State',{json.dumps(project)});"
            f"return s.depth==={undo_base['depth'] + 2}&&s.next_kind==='edit_config';",
            "two-layer undo stack ready",
        )

        # 输入框局部 Ctrl+Z 撤回胶囊且连线保留，局部重做恢复有效胶囊
        automation.eval(f"document.querySelector({json.dumps(PROMPT_INPUT)})?.editor?.commands.focus('end');return true;")
        wait_for(
            automation,
            f"return Boolean(document.querySelector({json.dumps(PROMPT_INPUT)})?.contains(document.activeElement));",
            "prompt refocused for local undo",
        )
        rd.press_keycode(KEY_Z, ctrl=True)
        wait_for(
            automation,
            "return document.querySelectorAll('[data-testid=prompt-ref-pill]').length===0;",
            "local undo removes inline pill",
        )
        assert "@雨夜主角" in dom.prompt_text(automation), dom.prompt_text(automation)
        assert dom.exists(automation, f'.react-flow__edge[data-id="{edge_id}"]'), "local undo keeps canvas edge"
        assert any(ref["source_node_id"] == source_id for ref in dom.get_node(automation, target_id)["node_references"])

        rd.press_keycode(KEY_Z, ctrl=True, shift=True)
        wait_for(
            automation,
            f"const pill=document.querySelector('[data-testid=prompt-ref-pill]');"
            f"return Boolean(pill)&&pill.dataset.slotId==={json.dumps(slot_id)}&&pill.dataset.valid==='true';",
            "local redo restores valid pill",
        )

        # 失焦回到面板外框，确认无多余 edit_config 入栈后执行项目级两步撤销与两步对称重做
        automation.eval(f"document.querySelector({json.dumps(DOCK)})?.focus();return true;")
        dom.wait_config_idle(automation)
        undo_after_blur = dom.mygo_call(automation, "Undo.State", project)
        assert undo_after_blur["depth"] == undo_base["depth"] + 2 and undo_after_blur["next_kind"] == "edit_config", undo_after_blur
        assert any(tok.get("slot_id") == slot_id for tok in dom.config_prompt_refs(dom.get_config(automation, target_id)))

        rd.press_keycode(KEY_Z, ctrl=True)
        dom.wait_config(
            automation,
            target_id,
            lambda cfg: dom.config_prompt_text(cfg) == "开场" and not dom.config_prompt_refs(cfg),
            "project undo step 1 reverts prompt",
        )
        wait_for(
            automation,
            "return document.querySelectorAll('[data-testid=prompt-ref-pill]').length===0;",
            "project undo step 1 removes pill",
        )
        assert dom.exists(automation, f'.react-flow__edge[data-id="{edge_id}"]'), "project undo step 1 keeps edge"
        assert any(slot["id"] == slot_id for slot in dom.get_config(automation, target_id)["references"])

        rd.press_keycode(KEY_Z, ctrl=True)
        wait_for(
            automation,
            f"return !document.querySelector('.react-flow__edge[data-id=\"{edge_id}\"]');",
            "project undo step 2 removes edge",
        )
        assert not any(ref["source_node_id"] == source_id for ref in dom.get_node(automation, target_id)["node_references"])
        assert not any(slot["id"] == slot_id for slot in dom.get_config(automation, target_id)["references"])

        rd.press_keycode(KEY_Z, ctrl=True, shift=True)
        wait_for(
            automation,
            f"return Boolean(document.querySelector('.react-flow__edge[data-id=\"{edge_id}\"]'));",
            "project redo step 1 restores edge",
        )
        assert any(
            slot["id"] == slot_id and slot["source_node_id"] == source_id
            for slot in dom.get_config(automation, target_id)["references"]
        )
        assert not dom.prompt_pills(automation)

        rd.press_keycode(KEY_Z, ctrl=True, shift=True)
        wait_for(
            automation,
            f"const pill=document.querySelector('[data-testid=prompt-ref-pill]');"
            f"return Boolean(pill)&&pill.dataset.slotId==={json.dumps(slot_id)}&&pill.dataset.valid==='true';",
            "project redo step 2 restores valid pill",
        )
        assert any(tok.get("slot_id") == slot_id for tok in dom.config_prompt_refs(dom.get_config(automation, target_id)))
        dom.flush_pending(automation)
        automation.menu("文件", "退出 Kurobako")


def verify_prompt_mention_link(ctx: SuiteContext) -> None:
    with ctx.make_temp_dir(prefix="kb-prompt-mention-link-") as temp:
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
                temp_path / "prompt-mention-link.log",
                lambda automation, _w, _p: _run_prompt_mention_link_flow(automation, temp_path, env),
            )
