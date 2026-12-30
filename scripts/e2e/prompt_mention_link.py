"""共享画布真实桌面验证 @ 提示词建连、编辑器局部撤销保边与项目级两步撤销/重做闭环"""

from __future__ import annotations

import json
from pathlib import Path
import time

from . import dom, providers
from .harness import Automation, wait_for
from .media_fixtures import write_png
from .remote_desktop import KEY_Z, RemoteDesktopSession

PROMPT_INPUT = "[data-testid=configuration-prompt-input]"
DOCK = "[data-testid=node-configuration-dock]"


def _ensure_keyboard_focus(automation: Automation, rd: RemoteDesktopSession) -> None:
    for _ in range(3):
        if automation.eval("return document.hasFocus();"):
            return
        rd.press_tab()
        time.sleep(0.2)
    raise AssertionError("page never gained keyboard focus")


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


def verify_prompt_mention_link(
    automation: Automation, temp_path: Path, env: dict[str, str], project: str
) -> None:
    """在共享画布中验证 @ 引用建连 -> 编辑器聚焦 Ctrl+Z 局部撤销保边 -> 失焦查 Undo.State -> 项目级两步撤销/重做"""
    if dom.exists(automation, DOCK):
        dom.close_config(automation)

    provider_id = providers.ensure_minimax_provider(
        automation,
        base_url="http://127.0.0.1:1",
        name="Mention Link MiniMax",
        models=("MiniMax-H3", "image-01", "MiniMax-H3-Image"),
    )
    existing = dom.mygo_call(automation, "Projects.GetCanvas", project)["nodes"]
    base_y = (
        max((float(e["y"]) + max(float(e["height"]), 180.0)) for e in existing) + 320.0
        if existing
        else 160.0
    )
    source_id = dom.add_node(automation, "image")
    sample = write_png(temp_path / "hero-ref.png", 320, 180, (92, 148, 196))
    dom.import_node_media(automation, source_id, sample)
    dom.rename_node(automation, source_id, "雨夜主角")
    target_id = dom.add_node(automation, "video")
    dom.mygo_call(
        automation,
        "Projects.UpdateNodePositions",
        project,
        [
            {"id": source_id, "x": 140.0, "y": base_y, "z_index": 110},
            {"id": target_id, "x": 560.0, "y": base_y, "z_index": 111},
        ],
    )
    dom.flush_pending(automation)
    target_vy = 160.0 - base_y
    dom.mygo_call(automation, "Projects.UpdateViewport", project, {"x": 0.0, "y": target_vy, "zoom": 1.0})
    wait_for(
        automation,
        "const w=document.querySelector('[data-testid=\"workspace\"]');"
        f"return Math.abs(Number(w.dataset.viewportX))<1&&Math.abs(Number(w.dataset.viewportY)-({target_vy}))<1"
        "&&Math.abs(Number(w.dataset.viewportZoom)-1)<0.01;",
        "mention link viewport ready",
    )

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
        dom.open_config(automation, target_id)
        _wait_prompt_ready(automation, "开场", "baseline prompt reopened")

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
        wait_for(
            automation,
            f"const el=document.querySelector('.react-flow__edge[data-id=\"{edge_id}\"]');"
            "return Boolean(el)&&!el.classList.contains('is-connection-feedback')&&!el.classList.contains('is-recently-created');",
            "real edge visible after @ link",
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

        # 失焦回到面板外框，查 Undo.State 后执行项目级两步撤销与两步对称重做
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
    dom.close_config(automation)
    dom.flush_pending(automation)
