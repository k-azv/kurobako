"""领域套件 9：多语言（en / zh-Hans / en-XA）启动同步、退出确认与核心界面布局验收"""

from __future__ import annotations

import json
import os
from pathlib import Path
from typing import Any

from e2e import dom, media_fixtures
from e2e.fake_provider import FakeProviderServer
from e2e.harness import (
    Automation,
    SuiteContext,
    isolated_desktop,
    make_app_env,
    restore_from_tray,
    start_app,
    tray_menu_labels,
    wait_for,
    wait_until,
    window_visible,
)
from e2e.remote_desktop import KEY_ESC, RemoteDesktopSession


QUIT_MESSAGE_EN_1 = (
    "There is 1 task still in progress. Quitting will interrupt unsent locally queued tasks, "
    "while tasks already sent remotely will resume on the next launch."
)
QUIT_MESSAGE_EN_2 = (
    "There are 2 tasks still in progress. Quitting will interrupt unsent locally queued tasks, "
    "while tasks already sent remotely will resume on the next launch."
)
QUIT_MESSAGE_ZH_2 = (
    "当前仍有 2 个进行中的任务，退出后将中断本地未发出的排队任务，"
    "已发往远端的任务会在下次启动时继续接回"
)
QUIT_MESSAGE_XA_2 = (
    "[Ţĥéŕé åŕé 2 ţåšķš šţîļļ îñ þŕöĝŕéšš. Ǫûîţţîñĝ ŵîļļ îñţéŕŕûþţ ûñšéñţ ļöçåļļý "
    "ǫûéûéð ţåšķš, ŵĥîļé ţåšķš åļŕéåðý šéñţ ŕéɱöţéļý ŵîļļ ŕéšûɱé öñ ţĥé ñéẋţ "
    "ļåûñçĥ. one two three four five six seven eight nine ten eleven twelve]"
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
        "pseudo": False,
    },
    "zh-Hans": {
        "html_lang": "zh-Hans",
        "menu_file": "文件",
        "menu_quit": "退出 Kurobako",
        "tray_show": "显示 Kurobako",
        "new_project": "新建项目",
        "search_placeholder": "搜索项目名称",
        "settings": "设置",
        "quit_title": "确认退出 Kurobako",
        "quit_buttons": ["取消", "确认退出"],
        "quit_message_2": QUIT_MESSAGE_ZH_2,
        "pseudo": False,
    },
    "en-XA": {
        "html_lang": "en-XA",
        "menu_file": "[Ƒîļé one]",
        "menu_quit": "[Ǫûîţ Ķûŕöƀåķö one two]",
        "tray_show": "[Šĥöŵ Ķûŕöƀåķö one two]",
        "new_project": "[Ñéŵ Þŕöĵéçţ one two]",
        "search_placeholder": "[Šéåŕçĥ þŕöĵéçţš one two]",
        "settings": "[Šéţţîñĝš one]",
        "generate_aria": "[Ĝéñéŕåţé one]",
        "viewer_aria": "[Ṁéðîå ṽîéŵéŕ one two]",
        "quit_title": "[Ǫûîţ Ķûŕöƀåķö? one two]",
        "quit_buttons": ["[Çåñçéļ one]", "[Ǫûîţ one]"],
        "quit_message_2": QUIT_MESSAGE_XA_2,
        "pseudo": True,
    },
}

CJK_SCAN_JS = r"""
const cjk = /[㐀-鿿]/;
const describe = (el) => ({
  tag: el.tagName,
  testid: el.getAttribute("data-testid") || "",
  cls: String(el.className || "").slice(0, 100),
});
const visible = (el) => {
  if (!el || !el.getClientRects().length) return false;
  const style = getComputedStyle(el);
  return style.display !== "none" && style.visibility !== "hidden";
};
const offenders = [];
const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
while (walker.nextNode()) {
  const node = walker.currentNode;
  const text = (node.nodeValue || "").trim();
  if (!text || !cjk.test(text)) continue;
  const parent = node.parentElement;
  if (!parent || !visible(parent)) continue;
  offenders.push({kind: "text", text: text.slice(0, 120), ...describe(parent)});
}
for (const el of document.querySelectorAll("[aria-label],[title],[placeholder],[alt]")) {
  for (const attr of ["aria-label", "title", "placeholder", "alt"]) {
    const value = el.getAttribute(attr);
    if (!value || !cjk.test(value)) continue;
    if (["title", "placeholder"].includes(attr) && !el.getClientRects().length) continue;
    offenders.push({kind: attr, text: value.slice(0, 120), ...describe(el)});
  }
}
return offenders.slice(0, 30);
"""

LAYOUT_SCAN_JS = r"""
const regions = [
  "[data-testid=project-list]", "[data-testid=new-project-button]", "[data-testid=project-card-meta]",
  "[data-testid=project-hud]", "[data-testid=canvas-toolbar]", "[data-testid=canvas-view-controls]",
  ".react-flow__node", "[data-testid=node-configuration-dock]", "[data-testid=configuration-footer]",
  "[data-testid=configuration-mode-tabs]", "[data-testid=media-viewer]",
  "[data-testid=viewer-stage-tools]", "[data-testid=viewer-footer]",
];
const controls = [
  "[data-testid=new-project-button]",
  "[data-testid=open-settings-button]",
  "[data-testid=workspace-settings-button]",
  "[data-testid=project-hud] button", "[data-testid=project-hud] a",
  "[data-testid=canvas-toolbar] button", "[data-testid=canvas-view-controls] button",
  "[data-testid=configuration-footer] button", "[data-testid=configuration-mode-tabs] button",
  "[data-testid=viewer-stage-tools] button", "[data-testid=viewer-footer] button",
  "[data-testid^=node-name-label-floating-]",
];
const violations = [];
const describe = (el) => ({
  tag: el.tagName,
  testid: el.getAttribute("data-testid") || "",
  cls: String(el.className || "").slice(0, 100),
  text: (el.innerText || "").trim().slice(0, 100),
});
const visible = (el) => {
  if (!el || !el.getClientRects().length) return false;
  const style = getComputedStyle(el);
  return style.display !== "none" && style.visibility !== "hidden";
};
const allowsEllipsis = (el) => {
  if (getComputedStyle(el).textOverflow === "ellipsis") return true;
  for (const child of el.querySelectorAll("*")) {
    if (getComputedStyle(child).textOverflow === "ellipsis") return true;
  }
  return false;
};
if (document.documentElement.scrollWidth > innerWidth + 1 || document.body.scrollWidth > innerWidth + 1) {
  violations.push({
    kind: "document-horizontal-overflow",
    doc: document.documentElement.scrollWidth,
    body: document.body.scrollWidth,
    vw: innerWidth,
  });
}
for (const selector of regions) {
  for (const root of document.querySelectorAll(selector)) {
    if (!visible(root)) continue;
    for (const el of [root, ...root.querySelectorAll("*")]) {
      if (!visible(el)) continue;
      if (["INPUT", "TEXTAREA", "SELECT", "OPTION", "BR", "SCRIPT", "STYLE"].includes(el.tagName)) continue;
      if (el.closest("svg")) continue;
      if (el.classList.contains("sr-only")) continue;
      const rect = el.getBoundingClientRect();
      if (rect.width <= 2 || rect.height <= 2) continue;
      const text = (el.innerText || "").trim();
      if (!text) continue;
      if (el.scrollWidth > el.clientWidth + 1 && el.clientWidth > 2 && !allowsEllipsis(el)) {
        violations.push({
          kind: "horizontal-clip",
          region: selector,
          sw: el.scrollWidth,
          cw: el.clientWidth,
          overlay: getComputedStyle(el).overflowX,
          ...describe(el),
        });
      }
    }
  }
}
for (const selector of controls) {
  for (const el of document.querySelectorAll(selector)) {
    if (!visible(el)) continue;
    const rect = el.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) {
      violations.push({ kind: "control-collapsed", selector, ...describe(el) });
      continue;
    }
    if (rect.left < -0.5 || rect.right > innerWidth + 0.5 || rect.top < -0.5 || rect.bottom > innerHeight + 0.5) {
      violations.push({
        kind: "control-out-of-viewport",
        selector,
        rect: { left: rect.left, right: rect.right, top: rect.top, bottom: rect.bottom },
        vw: innerWidth,
        vh: innerHeight,
        ...describe(el),
      });
    }
    const text = (el.innerText || "").trim();
    if (!text) continue;
    const elOverflow = el.scrollWidth > el.clientWidth + 1 && el.clientWidth > 2 && !allowsEllipsis(el);
    const childOverflow = [...el.querySelectorAll("*")].some(
      (child) => visible(child) && (child.innerText || "").trim() && child.scrollWidth > child.clientWidth + 1 && child.clientWidth > 2 && !allowsEllipsis(child)
    );
    if (elOverflow || childOverflow) {
      violations.push({ kind: "control-clipped", selector, ...describe(el) });
    }
  }
}
return violations.slice(0, 30);
"""


def _assert_no_cjk(automation: Automation, label: str) -> None:
    offenders = automation.eval(CJK_SCAN_JS)
    if offenders:
        raise AssertionError(f"hardcoded Chinese UI text remains on {label}: {offenders}")


def _assert_layout_clean(automation: Automation, label: str) -> None:
    violations = automation.eval(LAYOUT_SCAN_JS)
    if violations:
        raise AssertionError(f"localized layout overflow on {label}: {violations}")


def _assert_html_lang(automation: Automation, expected: str) -> None:
    actual = automation.eval(
        "return {lang: document.documentElement.lang, dir: document.documentElement.dir};"
    )
    if actual != {"lang": expected, "dir": "ltr"}:
        raise AssertionError(f"document language = {actual}, want lang={expected!r} dir='ltr'")


def _create_provider(automation: Automation, base_url: str) -> dict[str, Any]:
    return dom.mygo_call(
        automation,
        "Generation.CreateProvider",
        {
            "name": "MiniMax Demo",
            "track": "media",
            "preset_id": "minimax",
            "site_id": "cn",
            "protocol": "",
            "base_url": base_url,
            "api_key": "i18n-e2e-key",
            "manual_models": [],
        },
    )


def _submit_queued_task(
    automation: Automation, project_id: str, provider_id: str, prompt: str, index: int
) -> str:
    result = automation.eval(
        f"""
        const projectID = {json.dumps(project_id)};
        const providerID = {json.dumps(provider_id)};
        const prompt = {json.dumps(prompt)};
        const model = await window.mygo.call("Generation.ResolveProviderModel", providerID, "MiniMax-H3-Max", "video");
        const mode = model.modes.find((item) => item.id === "text-to-video") || model.modes[0];
        const params = {{}};
        for (const parameter of model.parameters) {{
          const override = (mode.parameter_overrides || {{}})[parameter.key];
          if (override && override.disabled) continue;
          const value = (override && override.default) || parameter.default || "";
          if (value !== "") params[parameter.key] = value;
        }}
        const created = await window.mygo.call("Projects.CreateCanvasNode", projectID, "video", {180 + index * 280}, 420);
        await window.mygo.call("Nodes.UpdateNodeConfig", created.node.id, {{
          provider_id: providerID,
          model_id: "MiniMax-H3-Max",
          input_mode: "text-to-video",
          prompt: [{{ type: "text", text: prompt }}],
          params,
          replace_params: true,
        }});
        const task = await window.mygo.call("Nodes.SubmitNodeTask", created.node.id);
        return task.id;
        """
    )
    return str(result)


def _wait_active_tasks(automation: Automation, project_id: str, expected: int, label: str) -> None:
    terminal = {"succeeded", "failed", "cancelled", "abandoned"}

    def ready() -> bool:
        tasks = dom.mygo_call(automation, "Generation.ListProjectTasks", project_id)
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
    _assert_no_cjk(automation, f"{tag} empty project home")
    _assert_layout_clean(automation, f"{tag} empty project home")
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
    if expected["pseudo"]:
        if not (new_button.startswith("[") and new_button.endswith("]")):
            raise AssertionError(f"{tag} new project button is not pseudo-localized: {new_button!r}")

    project_id = dom.create_project(automation, "I18n Demo Project")
    dom.back_to_projects(automation)
    dom.wait_selector(automation, f"[data-testid=project-card-{project_id}]", "project card")
    _assert_no_cjk(automation, f"{tag} project home with card")
    _assert_layout_clean(automation, f"{tag} project home with card")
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
    workspace_settings = automation.eval(
        "const el=document.querySelector('[data-testid=workspace-settings-button]');"
        "if(!el)return null;"
        "return {text:(el.textContent||'').trim(),aria:el.getAttribute('aria-label'),"
        "title:el.getAttribute('title'),legacy:!!document.querySelector('[data-testid=hud-providers-button]')};"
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
    _assert_no_cjk(automation, f"{tag} canvas workspace")
    _assert_layout_clean(automation, f"{tag} canvas workspace")

    dom.open_config(automation, image_node)
    dom.choose_model(automation, provider["id"], "image-01")
    dom.wait_config_idle(automation)
    wait_for(
        automation,
        "const b=document.querySelector('[data-testid=configuration-generate]');"
        f"return b?.getAttribute('aria-label')==={json.dumps(expected['generate_aria'])};",
        "generate action label",
    )
    _assert_no_cjk(automation, f"{tag} generation panel")
    _assert_layout_clean(automation, f"{tag} generation panel")
    if expected["pseudo"]:
        footer = dom.text_of(automation, "[data-testid=configuration-footer]")
        if "[Îɱåĝé one]" not in footer:
            raise AssertionError(f"{tag} generation footer missing pseudo node type: {footer!r}")
    else:
        footer = dom.text_of(automation, "[data-testid=configuration-footer]")
        if "Image" not in footer:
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
    _assert_no_cjk(automation, f"{tag} media viewer")
    _assert_layout_clean(automation, f"{tag} media viewer")
    if tag == "en":
        ctx.capture_visual(automation, "i18n-en-viewer.png")
    dom.press_escape(automation, "[data-testid=media-viewer]")
    dom.wait_selector(automation, "[data-testid=media-viewer]", "media viewer close", absent=True)
    return {"project": project_id, "provider": provider["id"]}


def _verify_tray_restore(
    automation: Automation, session, env: dict[str, str], label: str, tag: str
) -> None:
    dom.flush_pending(automation)
    dom.wait_for_saved(automation)
    automation.eval("await window.mygo.window.close(); return true;")
    wait_until(lambda: window_visible(automation) is False, f"{tag} window hidden to tray", timeout=5.0)
    restore_from_tray(session.pid, label=label, bus_address=env["DBUS_SESSION_BUS_ADDRESS"])
    wait_until(lambda: window_visible(automation) is True, f"{tag} tray restore", timeout=5.0)


def _run_locale(
    ctx: SuiteContext,
    tag: str,
    expected: dict[str, Any],
    fake: FakeProviderServer,
) -> None:
    with ctx.make_temp_dir(prefix=f"kb-i18n-{tag.lower()[:3]}-") as temp:
        temp_path = Path(temp)
        socket_path = temp_path / "automation.sock"
        env = make_app_env(
            os.environ.copy(),
            temp_path / "config",
            temp_path / "data",
            socket_path,
            extra={**ctx.extra_env, "MYGO_LOCALE": tag},
        )
        with isolated_desktop(temp_path, env):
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
                if tag in ("en", "en-XA"):
                    state = _assert_core_ui(automation, fake, tag, expected, ctx, temp_path)
                else:
                    new_button = dom.text_of(automation, "[data-testid=new-project-button]")
                    search_placeholder = automation.eval(
                        "return document.querySelector('[data-testid=project-search-input]')?.placeholder ?? '';"
                    )
                    if new_button != expected["new_project"] or search_placeholder != expected["search_placeholder"]:
                        raise AssertionError(
                            f"{tag} home labels = ({new_button!r}, {search_placeholder!r}), "
                            f"want ({expected['new_project']!r}, {expected['search_placeholder']!r})"
                        )
                    project_id = dom.create_project(automation, "I18n Demo Project")
                    dom.wait_for_saved(automation)
                    provider = _create_provider(automation, fake.base_url)
                    state = {"project": project_id, "provider": provider["id"]}

                _verify_tray_restore(automation, session, env, expected["tray_show"], tag)
                project_id, provider_id = state["project"], state["provider"]
                _submit_queued_task(automation, project_id, provider_id, "queued task 1", 0)
                _wait_active_tasks(automation, project_id, 1, f"{tag} first active task")
                payload_one = _capture_quit_payload(automation, expected["menu_file"], expected["menu_quit"])
                if payload_one.get("count") != 1:
                    raise AssertionError(f"{tag} first quit payload count = {payload_one}")
                if tag == "en":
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
    automation.eval(
        f"const el=document.querySelector({json.dumps(option_selector)});"
        "if(!el)throw new Error('missing language option');el.click();return true;"
    )
    wait_for(
        automation,
        "return !document.querySelector('[data-testid=settings-language-popup]');",
        f"language option {option} popup close",
    )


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


def _verify_locale_persistence(ctx: SuiteContext) -> None:
    with ctx.make_temp_dir(prefix="kb-i18n-persist-") as temp:
        temp_path = Path(temp)
        socket_path = temp_path / "automation.sock"
        env = make_app_env(
            os.environ.copy(),
            temp_path / "config",
            temp_path / "data",
            socket_path,
            extra=ctx.extra_env,
        )
        env.pop("MYGO_LOCALE", None)
        env["LANG"] = "en_US.UTF-8"
        env["LC_ALL"] = "en_US.UTF-8"
        env.pop("LANGUAGE", None)
        with isolated_desktop(temp_path, env):
            bus_address = env["DBUS_SESSION_BUS_ADDRESS"]
            session = start_app(
                ctx.app,
                env,
                socket_path,
                temp_path / "first.log",
                wait_selector="[data-testid=project-list]",
            )
            try:
                automation = session.automation
                _assert_html_lang(automation, "en")
                if dom.text_of(automation, "[data-testid=open-settings-button]") != "Settings":
                    raise AssertionError("first launch settings entry is not localized to English")
                if dom.text_of(automation, "[data-testid=new-project-button]") != "New Project":
                    raise AssertionError("first launch new project button is not localized to English")
                initial = dom.mygo_call(automation, "App.GetLocaleSettings")
                if initial.get("chosen_locale") != "" or initial.get("effective_locale") != "en":
                    raise AssertionError(f"first launch locale settings = {initial}")
                _wait_tray_labels(
                    session.pid,
                    bus_address,
                    ["Show Kurobako", "Quit Kurobako"],
                    "first launch tray menu",
                )

                automation.eval(
                    "document.querySelector('[data-testid=open-settings-button]').focus(); return true;"
                )
                dom.click(automation, "[data-testid=open-settings-button]")
                dom.wait_selector(
                    automation, "[data-testid=settings-modal]", "settings modal", visible=True
                )
                _wait_language_trigger(automation, "System")
                _select_settings_language(automation, "zh-Hans")
                wait_for(
                    automation,
                    "return document.documentElement.lang==='zh-Hans' && document.documentElement.dir==='ltr';",
                    "live zh-Hans html lang",
                )
                wait_for(
                    automation,
                    "const modal=document.querySelector('[data-testid=settings-modal]');"
                    "return !!modal && modal.textContent.includes('设置') && modal.textContent.includes('常规') && modal.textContent.includes('供应商');",
                    "settings modal zh-Hans copy",
                )
                wait_for(
                    automation,
                    "return document.querySelector('[data-testid=new-project-button]')?.textContent?.trim()==='新建项目'"
                    " && document.querySelector('[data-testid=open-settings-button]')?.textContent?.trim()==='设置';",
                    "project home live zh-Hans copy",
                )
                _wait_language_trigger(automation, "简体中文")
                _wait_tray_labels(
                    session.pid,
                    bus_address,
                    ["显示 Kurobako", "退出 Kurobako"],
                    "first launch tray menu hot rebuilt to zh-Hans",
                )

                dom.press_escape(automation, "[data-testid=settings-modal]")
                dom.wait_selector(
                    automation,
                    "[data-testid=settings-modal]",
                    "settings modal closed",
                    absent=True,
                )
                wait_for(
                    automation,
                    "return document.activeElement?.getAttribute('data-testid')==='open-settings-button';",
                    "focus restored to settings entry",
                )
                automation.menu("文件", "退出 Kurobako")
                wait_until(
                    lambda: session.process.poll() is not None,
                    "first launch quit through localized menu",
                    timeout=10.0,
                )
                if session.process.returncode != 0:
                    raise AssertionError(
                        f"first launch exited with status {session.process.returncode}"
                    )
            finally:
                session.close(graceful=False)

            second = start_app(
                ctx.app,
                env,
                socket_path,
                temp_path / "second.log",
                wait_selector="[data-testid=project-list]",
            )
            try:
                automation = second.automation
                _assert_html_lang(automation, "zh-Hans")
                persisted = dom.mygo_call(automation, "App.GetLocaleSettings")
                if (
                    persisted.get("chosen_locale") != "zh-Hans"
                    or persisted.get("effective_locale") != "zh-Hans"
                ):
                    raise AssertionError(f"second launch locale settings = {persisted}")
                if dom.text_of(automation, "[data-testid=new-project-button]") != "新建项目":
                    raise AssertionError("second launch new project button is not localized to zh-Hans")
                if dom.text_of(automation, "[data-testid=open-settings-button]") != "设置":
                    raise AssertionError("second launch settings entry is not localized to zh-Hans")

                dom.click(automation, "[data-testid=open-settings-button]")
                dom.wait_selector(
                    automation, "[data-testid=settings-modal]", "settings modal", visible=True
                )
                _wait_language_trigger(automation, "简体中文")
                _select_settings_language(automation, "system")
                wait_for(
                    automation,
                    "return document.documentElement.lang==='en' && document.documentElement.dir==='ltr';",
                    "system locale resolves to en",
                )
                _wait_language_trigger(automation, "System")
                wait_for(
                    automation,
                    "return document.querySelector('[data-testid=new-project-button]')?.textContent?.trim()==='New Project'"
                    " && document.querySelector('[data-testid=open-settings-button]')?.textContent?.trim()==='Settings';",
                    "project home switched back to English",
                )
                _wait_tray_labels(
                    second.pid,
                    bus_address,
                    ["Show Kurobako", "Quit Kurobako"],
                    "second launch tray menu hot rebuilt to English",
                )
                dom.press_escape(automation, "[data-testid=settings-modal]")
                dom.wait_selector(
                    automation,
                    "[data-testid=settings-modal]",
                    "settings modal closed",
                    absent=True,
                )
                automation.menu("File", "Quit Kurobako")
                wait_until(
                    lambda: second.process.poll() is not None,
                    "second launch quit through English menu",
                    timeout=10.0,
                )
                if second.process.returncode != 0:
                    raise AssertionError(
                        f"second launch exited with status {second.process.returncode}"
                    )
            finally:
                second.close(graceful=False)


def run(ctx: SuiteContext) -> None:
    with FakeProviderServer(queued_markers=("queued task",)) as fake:
        for tag, expected in LOCALE_CASES.items():
            _run_locale(ctx, tag, expected, fake)
    _verify_locale_persistence(ctx)
