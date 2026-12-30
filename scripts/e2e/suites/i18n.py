"""领域套件：多语言（en / zh-Hans / en-XA）启动同步、持久化、退出确认与核心界面烟测"""

from __future__ import annotations

import json
import os
from pathlib import Path
from typing import Any

from e2e import dom, media_fixtures, providers
from e2e.dom_physical_audit import assert_controls_clickable
from e2e.fake_provider import FakeProviderServer
from e2e.harness import (
    CAP_LINUX_TRAY,
    CAP_TRUSTED_INPUT,
    Automation,
    SuiteContext,
    isolated_desktop,
    make_scenario_env,
    start_app,
    tray_menu_labels,
    wait_for,
    wait_until,
    window_visible,
)
from e2e.i18n_checks import assert_layout_clean, assert_no_cjk
from e2e.remote_desktop import KEY_ESC, RemoteDesktopSession


REQUIRED_CAPABILITIES: tuple[str, ...] = (CAP_TRUSTED_INPUT, CAP_LINUX_TRAY)

QUIT_MESSAGE_EN_1 = (
    "There is 1 task still in progress. Quitting will interrupt unsent locally queued tasks "
    "and any queued or running local media jobs, while tasks already sent remotely will resume "
    "on the next launch."
)
QUIT_MESSAGE_EN_2 = (
    "There are 2 tasks still in progress. Quitting will interrupt unsent locally queued tasks "
    "and any queued or running local media jobs, while tasks already sent remotely will resume "
    "on the next launch."
)

LOCALE_CASES: dict[str, dict[str, Any]] = {
    "en": {
        "html_lang": "en",
        "menu_file": "File",
        "menu_quit": "Quit Kurobako",
        "tray_show": "Show Kurobako",
        "new_project": "New Project",
        "search_placeholder": "Search projects",
        "settings": "Settings",
        "generate_aria": "Generate",
        "viewer_aria": "Media viewer",
        "quit_title": "Quit Kurobako?",
        "quit_buttons": ["Cancel", "Quit"],
        "quit_message_1": QUIT_MESSAGE_EN_1,
        "quit_message_2": QUIT_MESSAGE_EN_2,
        "delete_blocked": "Project still has unfinished tasks",
        "delete_open": "Open project",
        "pseudo": False,
    },
    "zh-Hans": {
        "html_lang": "zh-Hans",
        "menu_file": "文件",
        "menu_quit": "退出 Kurobako",
        "tray_show": "显示 Kurobako",
        "new_project": "新建项目",
        "settings": "设置",
        "language_label": "简体中文",
        "settings_anchors": ["设置", "常规", "供应商"],
        "pseudo": False,
    },
    "en-XA": {
        "html_lang": "en-XA",
        "menu_file": "[Ƒîļé one]",
        "menu_quit": "[Ǫûîţ Ķûŕöƀåķö one two]",
        "new_project": "[Ñéŵ Þŕöĵéçţ one two]",
        "search_placeholder": "[Šéåŕçĥ þŕöĵéçţš one two]",
        "settings": "[Šéţţîñĝš one]",
        "generate_aria": "[Ĝéñéŕåţé one]",
        "viewer_aria": "[Ṁéðîå ṽîéŵéŕ one two]",
        "pseudo": True,
    },
}


def _assert_html_lang(automation: Automation, expected: str) -> None:
    actual = automation.eval(
        "return {lang: document.documentElement.lang, dir: document.documentElement.dir};"
    )
    if actual != {"lang": expected, "dir": "ltr"}:
        raise AssertionError(f"document language = {actual}, want lang={expected!r} dir='ltr'")


def _create_provider(automation: Automation, base_url: str) -> dict[str, Any]:
    return providers.create_minimax_provider(
        automation,
        "MiniMax Demo",
        base_url=base_url,
        api_key="i18n-e2e-key",
        models=("image-01", "MiniMax-H3-Image", "MiniMax-H3-Max"),
    )


def _submit_queued_task(
    automation: Automation, project_id: str, provider_id: str, prompt: str, index: int
) -> str:
    result = automation.eval(
        f"""
        const projectID = {json.dumps(project_id)};
        const providerID = {json.dumps(provider_id)};
        const prompt = {json.dumps(prompt)};
        const created = await window.mygo.call("Projects.CreateCanvasNode", projectID, "video", {180 + index * 280}, 420);
        const config = await window.mygo.call("Nodes.UpdateNodeConfig", created.node.id, {{
          provider_id: providerID,
          model_id: "MiniMax-H3-Max",
          input_mode: "text-to-video",
          prompt: [{{ type: "text", text: prompt }}],
        }});
        if (!config.evaluated || config.evaluated.model_status !== "available") {{
          throw new Error("node config evaluated model_status=" + JSON.stringify(config.evaluated && config.evaluated.model_status));
        }}
        const task = await window.mygo.call("Nodes.SubmitNodeTask", created.node.id);
        return task.id;
        """
    )
    return str(result)


def _wait_active_tasks(automation: Automation, project_id: str, expected: int, label: str) -> None:
    terminal = {"succeeded", "failed", "cancelled", "abandoned"}

    def ready() -> bool:
        tasks = dom.mygo_call(automation, "Generation.GetProjectTasksSnapshot", project_id, 50)["list_tasks"]
        active = [task for task in tasks if task.get("status") not in terminal]
        return len(active) >= expected and all(task.get("status") == "queued" for task in active[:expected])

    wait_until(ready, label, timeout=20.0)


def _capture_quit_payload(automation: Automation, menu_file: str, menu_quit: str) -> dict[str, Any]:
    automation.eval(
        "window.__kurobakoQuitPayloads = window.__kurobakoQuitPayloads || [];"
        "window.__kurobakoE2EConfirmQuit = (payload) => {"
        "window.__kurobakoQuitPayloads.push(payload); return false; }; return true;"
    )
    automation.menu(menu_file, menu_quit)
    return wait_until(
        lambda: automation.eval(
            "return window.__kurobakoQuitPayloads.length ? window.__kurobakoQuitPayloads.shift() : null;"
        ),
        "quit confirmation hook payload",
        timeout=5.0,
    )


def _assert_quit_payload(
    payload: dict[str, Any],
    *,
    title: str,
    message: str,
    buttons: list[str],
    count: int,
    label: str,
) -> None:
    expected = {"title": title, "message": message, "buttons": buttons, "count": count}
    if payload != expected:
        raise AssertionError(f"{label} quit payload = {payload}, want {expected}")


def _assert_core_ui(
    automation: Automation,
    fake: FakeProviderServer,
    tag: str,
    expected: dict[str, Any],
    ctx: SuiteContext,
    temp_path: Path,
) -> dict[str, str]:
    dom.wait_selector(automation, "[data-testid=project-list]", "project list")
    assert_no_cjk(automation, f"{tag} empty project home")
    assert_layout_clean(automation, f"{tag} empty project home")
    assert_controls_clickable(
        automation,
        f"{tag} empty project home",
        ["[data-testid=new-project-button]", "[data-testid=open-settings-button]"],
    )
    new_button = dom.text_of(automation, "[data-testid=new-project-button]")
    search_placeholder = automation.eval(
        "return document.querySelector('[data-testid=project-search-input]')?.placeholder ?? '';"
    )
    settings_label = dom.text_of(automation, "[data-testid=open-settings-button]")
    if (
        new_button != expected["new_project"]
        or search_placeholder != expected["search_placeholder"]
        or settings_label != expected["settings"]
    ):
        raise AssertionError(
            f"{tag} home labels = ({new_button!r}, {search_placeholder!r}, {settings_label!r}), "
            f"want ({expected['new_project']!r}, {expected['search_placeholder']!r}, {expected['settings']!r})"
        )
    if expected["pseudo"] and not (new_button.startswith("[") and new_button.endswith("]")):
        raise AssertionError(f"{tag} new project button is not pseudo-localized: {new_button!r}")

    project_id = dom.create_project(automation, "I18n Demo Project")
    dom.back_to_projects(automation)
    dom.wait_selector(automation, f"[data-testid=project-card-{project_id}]", "project card")
    assert_no_cjk(automation, f"{tag} project home with card")
    assert_layout_clean(automation, f"{tag} project home with card")
    assert_controls_clickable(
        automation,
        f"{tag} project home with card",
        ["[data-testid=new-project-button]", f"[data-testid=project-card-more-{project_id}]"],
    )
    if tag == "en":
        ctx.capture_visual(automation, "i18n-en-projects.png")
    dom.open_project(automation, project_id)
    dom.wait_for_saved(automation)

    provider = _create_provider(automation, fake.base_url)
    png = media_fixtures.write_png(temp_path / "i18n-ref.png", 320, 180, (70, 130, 160))
    image_node = dom.add_node(automation, "image")
    dom.import_node_media(automation, image_node, png)
    wait_for(
        automation,
        f"const img=document.querySelector('[data-id=\"{image_node}\"] img');"
        "return !!img && img.complete && img.naturalWidth===320;",
        "imported image ready",
    )
    dom.add_node(automation, "text")
    wait_for(automation, "return document.querySelectorAll('.react-flow__node').length===2;", "two canvas nodes")
    dom.wait_selector(automation, "[data-testid=add-text]", "add text menu closed", absent=True)
    workspace_settings = automation.eval(
        "const el=document.querySelector('[data-testid=workspace-settings-button]');"
        "if(!el)return null;"
        "return {text:(el.textContent||'').trim(),aria:el.getAttribute('aria-label'),"
        "title:el.getAttribute('title'),legacy:!!document.querySelector('[data-testid=hud-providers-button]')};"  # allow-removed-testid: verify legacy topbar button stays absent
    )
    if workspace_settings is None:
        raise AssertionError(f"{tag} workspace settings button missing")
    if (
        workspace_settings["text"] != ""
        or workspace_settings["aria"] != expected["settings"]
        or workspace_settings["title"] != expected["settings"]
        or workspace_settings["legacy"]
    ):
        raise AssertionError(
            f"{tag} workspace settings button = {workspace_settings}, want label {expected['settings']!r} without visible text or legacy button"
        )
    assert_no_cjk(automation, f"{tag} canvas workspace")
    assert_layout_clean(automation, f"{tag} canvas workspace")
    assert_controls_clickable(
        automation,
        f"{tag} canvas workspace",
        ["[data-testid=workspace-settings-button]", "[data-testid=zoom-fit]"],
    )

    dom.open_config(automation, image_node)
    dom.choose_model(automation, provider["id"], "image-01")
    dom.wait_config_idle(automation)
    wait_for(
        automation,
        "const b=document.querySelector('[data-testid=configuration-generate]');"
        f"return b?.getAttribute('aria-label')==={json.dumps(expected['generate_aria'])};",
        "generate action label",
    )
    assert_no_cjk(automation, f"{tag} generation panel")
    assert_layout_clean(automation, f"{tag} generation panel")
    assert_controls_clickable(
        automation,
        f"{tag} generation panel",
        # 无提示词时内层 button 刻意设 pointer-events-none 让悬停落到 slot 以显示禁用原因 tooltip
        ["[data-testid=configuration-generate-slot]"],
    )
    footer = dom.text_of(automation, "[data-testid=configuration-footer]")
    if expected["pseudo"]:
        if "[Îɱåĝé one]" not in footer:
            raise AssertionError(f"{tag} generation footer missing pseudo node type: {footer!r}")
    elif "Image" not in footer:
        raise AssertionError(f"{tag} generation footer missing node type: {footer!r}")
    if tag == "en":
        ctx.capture_visual(automation, "i18n-en-workspace-panel.png")
    elif tag == "en-XA":
        ctx.capture_visual(automation, "i18n-en-XA-workspace-panel.png")
    dom.close_config(automation)

    card_rect = dom.rect_of(automation, f'[data-id="{image_node}"] .node-main-card')
    dom.double_click(
        automation,
        f'[data-id="{image_node}"] .node-main-card',
        point=(card_rect["left"] + card_rect["width"] * 0.82, card_rect["top"] + card_rect["height"] * 0.18),
    )
    dom.wait_selector(automation, "[data-testid=media-viewer]", "media viewer", visible=True)
    wait_for(
        automation,
        "const img=document.querySelector('[data-testid=media-viewer] img');"
        "return !!img && img.complete && img.naturalWidth===320;",
        "viewer image ready",
    )
    viewer_aria = automation.eval(
        "return document.querySelector('[data-testid=media-viewer]')?.getAttribute('aria-label') ?? '';"
    )
    if viewer_aria != expected["viewer_aria"]:
        raise AssertionError(f"{tag} viewer aria-label = {viewer_aria!r}, want {expected['viewer_aria']!r}")
    assert_no_cjk(automation, f"{tag} media viewer")
    assert_layout_clean(automation, f"{tag} media viewer")
    assert_controls_clickable(
        automation,
        f"{tag} media viewer",
        ["[data-testid=media-viewer] .viewer-stage-chrome button"],
    )
    if tag == "en":
        ctx.capture_visual(automation, "i18n-en-viewer.png")
    dom.press_escape(automation, "[data-testid=media-viewer]")
    dom.wait_selector(automation, "[data-testid=media-viewer]", "media viewer close", absent=True)
    return {"project": project_id, "provider": provider["id"]}


def _verify_delete_blocked_feedback(
    automation: Automation, project_id: str, tag: str, expected: dict[str, Any]
) -> None:
    if dom.exists(automation, "[data-testid=workspace]"):
        dom.back_to_projects(automation)
    dom.wait_selector(automation, f"[data-testid=project-card-{project_id}]", f"{tag} blocked project card")
    dom.click(automation, f"[data-testid=project-card-more-{project_id}]")
    dom.wait_selector(automation, "[data-testid=project-card-menu]", f"{tag} blocked menu", visible=True)
    dom.click(automation, "[data-testid=project-context-delete]")
    dom.wait_selector(automation, "[data-testid=delete-project-dialog]", f"{tag} blocked dialog", visible=True)
    dom.click(automation, "[data-testid=delete-project-confirm]")
    dom.wait_selector(automation, "[data-testid=delete-project-blocked]", f"{tag} delete blocked", visible=True)
    state = automation.eval(
        "return {blocked:(document.querySelector('[data-testid=delete-project-blocked]')?.textContent??'').trim(),"
        "confirm:!!document.querySelector('[data-testid=delete-project-confirm]'),"
        "open:(document.querySelector('[data-testid=delete-project-open]')?.textContent??'').trim()};"
    )
    assert not state["confirm"], state
    assert state["blocked"] == expected["delete_blocked"], state
    assert state["open"] == expected["delete_open"], state
    assert_no_cjk(automation, f"{tag} delete blocked dialog")
    assert_layout_clean(automation, f"{tag} delete blocked dialog")
    assert_controls_clickable(
        automation,
        f"{tag} delete blocked dialog",
        ["[data-testid=delete-project-open]"],
    )
    dom.click(automation, "[data-testid=delete-project-open]")
    dom.wait_selector(automation, "[data-testid=delete-project-dialog]", f"{tag} blocked dialog closed", absent=True)
    wait_for(
        automation,
        f"return document.querySelector('[data-testid=\"workspace\"]')?.dataset.projectId==={json.dumps(project_id)};",
        f"{tag} blocked open project workspace",
    )


def _run_locale_smoke(
    ctx: SuiteContext,
    tag: str,
    expected: dict[str, Any],
    fake: FakeProviderServer,
    desktop: tuple[Path, dict[str, str]],
    *,
    verify_quit_dialog: bool = False,
) -> None:
    desktop_temp, desktop_env = desktop
    temp_path = desktop_temp / f"loc-{tag.lower()}"
    socket_path = desktop_temp / f"l-{tag.lower()}.sock"
    env = make_scenario_env(
        desktop_env,
        temp_path,
        socket_path,
        content_size="1280x860",
        extra={**ctx.extra_env, "MYGO_LOCALE": tag},
    )
    session = start_app(
        ctx.app,
        env,
        socket_path,
        temp_path / "app.log",
        wait_selector="[data-testid=project-list]",
    )
    try:
        automation = session.automation
        _assert_html_lang(automation, expected["html_lang"])
        state = _assert_core_ui(automation, fake, tag, expected, ctx, temp_path)

        if verify_quit_dialog:
            project_id, provider_id = state["project"], state["provider"]
            _submit_queued_task(automation, project_id, provider_id, "queued task 1", 0)
            _wait_active_tasks(automation, project_id, 1, f"{tag} first active task")
            payload_one = _capture_quit_payload(automation, expected["menu_file"], expected["menu_quit"])
            _assert_quit_payload(
                payload_one,
                title=expected["quit_title"],
                message=expected["quit_message_1"],
                buttons=expected["quit_buttons"],
                count=1,
                label=f"{tag} singular",
            )

            _submit_queued_task(automation, project_id, provider_id, "queued task 2", 1)
            _wait_active_tasks(automation, project_id, 2, f"{tag} two active tasks")
            payload_two = _capture_quit_payload(automation, expected["menu_file"], expected["menu_quit"])
            _assert_quit_payload(
                payload_two,
                title=expected["quit_title"],
                message=expected["quit_message_2"],
                buttons=expected["quit_buttons"],
                count=2,
                label=f"{tag} plural",
            )

            _verify_delete_blocked_feedback(automation, project_id, tag, expected)

            with RemoteDesktopSession(env) as rd:
                if not automation.eval("return document.hasFocus();"):
                    rd.press_tab()
                    wait_for(automation, "return document.hasFocus();", "window focus before native dialog")
                automation.eval("delete window.__kurobakoE2EConfirmQuit; return true;")
                automation.menu(expected["menu_file"], expected["menu_quit"])
                wait_until(
                    lambda: automation.eval("return document.hasFocus();") is False,
                    f"{tag} native quit dialog opened",
                    timeout=5.0,
                )
                if session.process.poll() is not None or window_visible(automation) is not True:
                    raise AssertionError(f"{tag} native quit dialog closed the window or exited")
                rd.press_keycode(KEY_ESC)
                wait_until(
                    lambda: automation.eval("return document.hasFocus();") is True,
                    f"{tag} native quit dialog canceled",
                    timeout=5.0,
                )
                if session.process.poll() is not None:
                    raise AssertionError(f"{tag} canceled native quit dialog exited the app")
                _assert_quit_payload(
                    _capture_quit_payload(automation, expected["menu_file"], expected["menu_quit"]),
                    title=expected["quit_title"],
                    message=expected["quit_message_2"],
                    buttons=expected["quit_buttons"],
                    count=2,
                    label=f"{tag} after native dialog cancel",
                )

            automation.eval("window.__kurobakoE2EConfirmQuit = () => true; return true;")

        automation.menu(expected["menu_file"], expected["menu_quit"])
        wait_until(
            lambda: session.process.poll() is not None,
            f"{tag} quit through localized menu",
            timeout=10.0,
        )
        if session.process.returncode != 0:
            raise AssertionError(
                f"{tag} localized quit exited with status {session.process.returncode}"
            )
    finally:
        session.close(graceful=False)


def _wait_language_trigger(automation: Automation, label: str) -> None:
    wait_for(
        automation,
        "const el=document.querySelector('[data-testid=settings-language-trigger]');"
        f"return !!el && (el.textContent||'').trim()==={json.dumps(label)};",
        f"settings language trigger {label}",
    )


def _select_settings_language(automation: Automation, option: str) -> None:
    trigger = "[data-testid=settings-language-trigger]"
    dom.wait_selector(automation, trigger, "settings language trigger", visible=True)
    dom.click(automation, trigger)
    option_selector = f"[data-testid=settings-language-option-{option}]"
    dom.wait_selector(automation, option_selector, f"language option {option}", visible=True)
    dom.real_click(automation, option_selector)
    try:
        # Base UI Select 在触发器获焦后会置 forceMount=true 并保留隐藏的 popup 节点，
        # 因此同时校验触发器已关闭、无打开/退场态且弹窗几何尺寸归零（或已卸载）
        wait_for(
            automation,
            "const t=document.querySelector('[data-testid=settings-language-trigger]');"
            "const p=document.querySelector('[data-testid=settings-language-popup]');"
            "if(!t||t.hasAttribute('data-popup-open'))return false;"
            "if(!p)return true;"
            "const r=p.getBoundingClientRect();"
            "return !p.hasAttribute('data-open')&&!p.hasAttribute('data-ending-style')&&r.width===0&&r.height===0;",
            f"language option {option} popup close",
        )
    except AssertionError as cause:
        diag = automation.eval(
            "const t=document.querySelector('[data-testid=settings-language-trigger]');"
            "const p=document.querySelector('[data-testid=settings-language-popup]');"
            f"const o=document.querySelector({json.dumps(option_selector)});"
            "return {"
            "lang:document.documentElement.lang,"
            "triggerText:t?.textContent?.trim()??null,"
            "triggerOpen:t?.hasAttribute('data-popup-open')??null,"
            "triggerDisabled:t?.disabled??null,"
            "popupOpen:p?.hasAttribute('data-open')??null,"
            "popupEnding:p?.hasAttribute('data-ending-style')??null,"
            "popupOpacity:p?getComputedStyle(p).opacity:null,"
            "popupAnims:p?.getAnimations?.().map(a=>({name:a.transitionProperty||a.animationName||'',state:a.playState}))??null,"
            "optionSelected:o?.getAttribute('aria-selected')??null"
            "};"
        )
        raise AssertionError(f"{cause}; diag={diag}") from cause


def _wait_tray_labels(pid: int, bus_address: str, expected: list[str], label: str) -> None:
    last: list[str] | Exception | None = None

    def matches() -> bool:
        nonlocal last
        try:
            last = tray_menu_labels(pid, bus_address)
        except Exception as cause:
            last = cause
            return False
        return last == expected

    try:
        wait_until(matches, label, timeout=10.0)
    except AssertionError as cause:
        raise AssertionError(f"{label}: tray labels = {last}, want {expected}") from cause


def _verify_locale_persistence(
    ctx: SuiteContext, desktop: tuple[Path, dict[str, str]]
) -> None:
    en = LOCALE_CASES["en"]
    zh = LOCALE_CASES["zh-Hans"]
    desktop_temp, desktop_env = desktop
    temp_path = desktop_temp / "persist"
    socket_path = desktop_temp / "persist.sock"
    env = make_scenario_env(
        desktop_env,
        temp_path,
        socket_path,
        content_size="1280x860",
        extra=ctx.extra_env,
    )
    env.pop("MYGO_LOCALE", None)
    env["LANG"] = "en_US.UTF-8"
    env["LC_ALL"] = "en_US.UTF-8"
    env.pop("LANGUAGE", None)
    bus_address = env["DBUS_SESSION_BUS_ADDRESS"]

    first = start_app(
        ctx.app,
        env,
        socket_path,
        temp_path / "first.log",
        wait_selector="[data-testid=project-list]",
    )
    try:
        automation = first.automation
        _assert_html_lang(automation, en["html_lang"])
        if dom.text_of(automation, "[data-testid=open-settings-button]") != en["settings"]:
            raise AssertionError("first launch settings entry is not localized to English")
        if dom.text_of(automation, "[data-testid=new-project-button]") != en["new_project"]:
            raise AssertionError("first launch new project button is not localized to English")
        initial = dom.mygo_call(automation, "App.GetLocaleSettings")
        if initial.get("chosen_locale") != "" or initial.get("effective_locale") != "en":
            raise AssertionError(f"first launch locale settings = {initial}")
        _wait_tray_labels(
            first.pid,
            bus_address,
            [en["tray_show"], en["menu_quit"]],
            "first launch tray menu",
        )

        dom.click(automation, "[data-testid=open-settings-button]")
        dom.wait_selector(automation, "[data-testid=settings-modal]", "settings modal", visible=True)
        _wait_language_trigger(automation, "System")
        _select_settings_language(automation, "zh-Hans")
        wait_for(
            automation,
            "return document.documentElement.lang==='zh-Hans' && document.documentElement.dir==='ltr';",
            "live zh-Hans html lang",
        )
        anchors_js = " && ".join(
            f"modal.textContent.includes({json.dumps(anchor)})" for anchor in zh["settings_anchors"]
        )
        wait_for(
            automation,
            f"const modal=document.querySelector('[data-testid=settings-modal]');return !!modal && {anchors_js};",
            "settings modal zh-Hans copy",
        )
        wait_for(
            automation,
            f"return document.querySelector('[data-testid=new-project-button]')?.textContent?.trim()==={json.dumps(zh['new_project'])}"
            f" && document.querySelector('[data-testid=open-settings-button]')?.textContent?.trim()==={json.dumps(zh['settings'])};",
            "project home live zh-Hans copy",
        )
        _wait_language_trigger(automation, zh["language_label"])
        _wait_tray_labels(
            first.pid,
            bus_address,
            [zh["tray_show"], zh["menu_quit"]],
            "first launch tray menu hot rebuilt to zh-Hans",
        )
        dom.press_escape(automation, "[data-testid=settings-modal]")
        dom.wait_selector(automation, "[data-testid=settings-modal]", "settings modal closed", absent=True)
        automation.menu(zh["menu_file"], zh["menu_quit"])
        wait_until(
            lambda: first.process.poll() is not None,
            "first launch quit through zh-Hans menu",
            timeout=10.0,
        )
        if first.process.returncode != 0:
            raise AssertionError(f"first launch exited with status {first.process.returncode}")
    finally:
        first.close(graceful=False)

    second = start_app(
        ctx.app,
        env,
        socket_path,
        temp_path / "second.log",
        wait_selector="[data-testid=project-list]",
    )
    try:
        automation = second.automation
        _assert_html_lang(automation, zh["html_lang"])
        persisted = dom.mygo_call(automation, "App.GetLocaleSettings")
        if (
            persisted.get("chosen_locale") != "zh-Hans"
            or persisted.get("effective_locale") != "zh-Hans"
        ):
            raise AssertionError(f"second launch locale settings = {persisted}")
        if dom.text_of(automation, "[data-testid=new-project-button]") != zh["new_project"]:
            raise AssertionError("second launch new project button is not localized to zh-Hans")
        if dom.text_of(automation, "[data-testid=open-settings-button]") != zh["settings"]:
            raise AssertionError("second launch settings entry is not localized to zh-Hans")

        dom.click(automation, "[data-testid=open-settings-button]")
        dom.wait_selector(automation, "[data-testid=settings-modal]", "settings modal", visible=True)
        _wait_language_trigger(automation, zh["language_label"])
        _select_settings_language(automation, "system")
        wait_for(
            automation,
            "return document.documentElement.lang==='en' && document.documentElement.dir==='ltr';",
            "system locale resolves to en",
        )
        _wait_language_trigger(automation, "System")
        wait_for(
            automation,
            f"return document.querySelector('[data-testid=new-project-button]')?.textContent?.trim()==={json.dumps(en['new_project'])}"
            f" && document.querySelector('[data-testid=open-settings-button]')?.textContent?.trim()==={json.dumps(en['settings'])};",
            "project home switched back to English",
        )
        _wait_tray_labels(
            second.pid,
            bus_address,
            [en["tray_show"], en["menu_quit"]],
            "second launch tray menu hot rebuilt to English",
        )
        dom.press_escape(automation, "[data-testid=settings-modal]")
        dom.wait_selector(automation, "[data-testid=settings-modal]", "settings modal closed", absent=True)
        automation.menu(en["menu_file"], en["menu_quit"])
        wait_until(
            lambda: second.process.poll() is not None,
            "second launch quit through English menu",
            timeout=10.0,
        )
        if second.process.returncode != 0:
            raise AssertionError(f"second launch exited with status {second.process.returncode}")
    finally:
        second.close(graceful=False)


def run(ctx: SuiteContext) -> None:
    with ctx.make_temp_dir(prefix="kb-i18n-") as temp:
        desktop_temp = Path(temp)
        desktop_env = os.environ.copy()
        with isolated_desktop(desktop_temp, desktop_env, content_size="1280x860"):
            desktop = (desktop_temp, desktop_env)
            with FakeProviderServer(queued_markers=("queued task",)) as fake:
                _run_locale_smoke(
                    ctx, "en", LOCALE_CASES["en"], fake, desktop, verify_quit_dialog=True
                )
                _run_locale_smoke(ctx, "en-XA", LOCALE_CASES["en-XA"], fake, desktop)
            _verify_locale_persistence(ctx, desktop)
