"""共享多语言扫描原语与项目管理文案/布局双语验收流程"""

from __future__ import annotations

import json
from pathlib import Path
from typing import Any

from e2e import db, dom
from e2e.dom_physical_audit import PROJECT_CARD_OVERLAP_PAIRS, assert_physical_dom_health
from e2e.harness import Automation, wait_for
from e2e.media_fixtures import write_png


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
  "[data-testid=project-sort-trigger]", "[data-testid=project-sort-popup]",
  "[data-testid=project-card-menu]", "[data-testid=project-duplicate-toast]",
  "[data-testid=delete-project-dialog]", "[data-testid=project-reclaim-warning]",
  "[data-testid=project-hud]", "[data-testid=canvas-toolbar]", "[data-testid=canvas-view-controls]",
  "[data-testid=canvas-search-bar]", "[data-testid=canvas-connection-visibility-menu]",
  "[data-testid=canvas-minimap]",
  "[data-testid=canvas-notice]",
  "[data-testid=selection-context-menu]", "[data-testid=batch-export-dialog]",
  "[data-testid=node-action-bar]", "[data-testid=node-action-bar-edit-menu]",
  "[data-testid=node-action-bar-extract-frame-menu]", "[data-testid=viewer-edit-menu]",
  "[data-testid=viewer-extract-frame-menu]", "[data-testid=viewer-stage-edit-menu]",
  "[data-testid=viewer-stage-extract-frame-menu]", "[data-testid=viewer-extract-frame-feedback]",
  "[data-testid=version-context-menu]", "[data-testid=viewer-branch-feedback]",
  "[data-testid=viewer-filmstrip]",
  ".react-flow__node", "[data-testid=node-configuration-dock]", "[data-testid=configuration-footer]",
  "[data-testid=configuration-mode-tabs]", "[data-testid=media-viewer]",
  "[data-testid=viewer-stage-tools]", ".viewer-stage-chrome", "[data-testid=viewer-footer]",
  "[data-testid=viewer-metadata-panel]",
];
const controls = [
  "[data-testid=new-project-button]",
  "[data-testid=open-settings-button]",
  "[data-testid=workspace-settings-button]",
  "[data-testid=project-sort-trigger]",
  "[data-testid^=project-card-pin-]", "[data-testid^=project-card-more-]",
  "[data-testid=project-duplicate-toast-open]", "[data-testid=project-duplicate-toast-dismiss]",
  "[data-testid=delete-project-confirm]", "[data-testid=delete-project-cancel]",
  "[data-testid=delete-project-open]", "[data-testid=project-reclaim-warning-dismiss]",
  "[data-testid=project-hud] button", "[data-testid=project-hud] a",
  "[data-testid=canvas-toolbar] button", "[data-testid=canvas-view-controls] button",
  "[data-testid=canvas-search-bar] button",
  "[data-testid=canvas-connection-visibility-trigger]", "[role=menuitemradio]",
  "[data-testid=canvas-minimap-toggle]",
  "[data-testid=selection-context-export]",
  "[data-testid=configuration-footer] button", "[data-testid=configuration-mode-tabs] button",
  "[data-testid=viewer-stage-tools] button", ".viewer-stage-chrome button", "[data-testid=viewer-footer] button",
  "[data-testid=node-action-bar] button",
  "[data-testid=node-action-bar-edit-menu] [role=menuitem]",
  "[data-testid=node-action-bar-extract-frame-menu] [role=menuitem]",
  "[data-testid=viewer-edit-menu] [role=menuitem]",
  "[data-testid=viewer-extract-frame-menu] [role=menuitem]",
  "[data-testid=viewer-stage-edit-menu] [role=menuitem]",
  "[data-testid=viewer-stage-extract-frame-menu] [role=menuitem]",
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
      if (el.matches(".volume-control--vertical, .volume-popover--vertical")) continue;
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


def assert_no_cjk(automation: Automation, label: str) -> None:
    offenders = automation.eval(CJK_SCAN_JS)
    if offenders:
        raise AssertionError(f"hardcoded Chinese UI text remains on {label}: {offenders}")


def assert_layout_clean(automation: Automation, label: str) -> None:
    violations = automation.eval(LAYOUT_SCAN_JS)
    if violations:
        raise AssertionError(f"localized layout overflow on {label}: {violations}")


def wait_card_id_by_title(automation: Automation, title: str, label: str) -> str:
    value = wait_for(
        automation,
        "return [...document.querySelectorAll('[data-testid=\"project-list\"] [data-project-card]')]"
        f".find(c=>c.querySelector('[data-testid=\"project-card-title\"]')?.textContent.trim()==={json.dumps(title)})"
        "?.dataset.projectCard||null;",
        label,
    )
    return str(value)


def wait_card_titles(
    automation: Automation, expected: list[str], label: str, *, section: str | None = None
) -> None:
    scope = (
        f'[data-testid="project-section-{section}"] '
        if section is not None
        else '[data-testid="project-list"] '
    )
    selector = scope + '[data-testid="project-card-title"]'
    wait_for(
        automation,
        f"const exp={json.dumps(expected)},got=[...document.querySelectorAll({json.dumps(selector)})].map(e=>e.textContent.trim());"
        "return got.length===exp.length&&got.every((t,i)=>t===exp[i]);",
        label,
    )


def verify_project_management_i18n(
    automation: Automation, tag: str, expected: dict[str, Any], project_id: str, project_name: str
) -> None:
    assert dom.text_of(automation, "[data-testid=project-sort-trigger]") == expected["sort_updated"]
    assert (
        automation.eval(
            "return document.querySelector('[data-testid=project-sort-trigger]')?.getAttribute('aria-label')??'';"
        )
        == expected["sort_label"]
    )
    dom.click(automation, "[data-testid=project-sort-trigger]")
    dom.wait_selector(automation, "[data-testid=project-sort-popup]", f"{tag} project sort popup", visible=True)
    dom.wait_dialog_settled(automation, "[data-testid=project-sort-popup]", f"{tag} project sort popup settled")
    options = automation.eval(
        "return ['updated','created','name'].map(m=>document.querySelector(`[data-testid=project-sort-option-${m}]`)?.textContent?.trim()??'');"
    )
    assert options == [expected["sort_updated"], expected["sort_created"], expected["sort_name"]], options
    if tag == "en":
        assert_no_cjk(automation, "en project sort popup")
    assert_layout_clean(automation, f"{tag} project sort popup")
    dom.real_click(automation, "[data-testid=project-sort-option-updated]")
    wait_for(
        automation,
        "const p=document.querySelector('[data-testid=project-sort-popup]');return !p||p.getBoundingClientRect().width===0;",
        f"{tag} sort popup closed",
    )

    card = automation.eval(
        f"""
        const c=document.querySelector('[data-testid="project-card-{project_id}"]');
        const u=c?.querySelector('[data-testid="project-card-updated"]');
        const pin=c?.querySelector('[data-testid="project-card-pin-{project_id}"]');
        const more=c?.querySelector('[data-testid="project-card-more-{project_id}"]');
        return {{
          counts:(c?.querySelector('[data-testid="project-card-counts"]')?.textContent??'').trim(),
          updated:(u?.textContent??'').trim(),
          pinAria:pin?.getAttribute('aria-label')??'', pinPressed:pin?.getAttribute('aria-pressed')??'',
          moreAria:more?.getAttribute('aria-label')??''
        }};
        """
    )
    assert card["counts"] == expected["card_counts"], card
    assert card["updated"].startswith(expected["card_updated_prefix"]) and len(card["updated"]) > len(
        expected["card_updated_prefix"]
    ), card
    updated_tooltip = dom.read_tooltip(
        automation,
        f'[data-testid="project-card-{project_id}"] [data-testid="project-card-updated"]',
        f"{tag} project card updated tooltip",
    )
    assert updated_tooltip.startswith(expected["card_updated_title_prefix"]) and (
        "\n" + expected["card_created_title_prefix"]
    ) in updated_tooltip, updated_tooltip
    pin_tooltip = dom.read_tooltip(
        automation,
        f'[data-testid="project-card-pin-{project_id}"]',
        f"{tag} project card pin tooltip",
    )
    assert pin_tooltip == expected["pin"], pin_tooltip
    assert card["pinAria"] == expected["pin_aria"].format(name=project_name), card
    assert card["pinPressed"] == "false", card
    more_tooltip = dom.read_tooltip(
        automation,
        f'[data-testid="project-card-more-{project_id}"]',
        f"{tag} project card more tooltip",
    )
    assert more_tooltip == expected["more_title"], more_tooltip
    assert card["moreAria"] == expected["more_aria"].format(name=project_name), card

    dom.click(automation, f"[data-testid=project-card-more-{project_id}]")
    dom.wait_selector(automation, "[data-testid=project-card-menu]", f"{tag} project card menu", visible=True)
    dom.wait_dialog_settled(automation, "[data-testid=project-card-menu]", f"{tag} project card menu settled")
    menu = automation.eval(
        "const m=document.querySelector('[data-testid=project-card-menu]');"
        "return {aria:m?.getAttribute('aria-label')??'',items:[...m?.querySelectorAll('[role=menuitem]')??[]].map(e=>e.textContent.trim())};"
    )
    assert menu["aria"] == expected["menu_aria"].format(name=project_name), menu
    assert menu["items"] == [
        expected["menu_open"],
        expected["pin"],
        expected["menu_rename"],
        expected["menu_duplicate"],
        expected["menu_delete"],
    ], menu
    if tag == "en":
        assert_no_cjk(automation, "en project card menu")
    assert_layout_clean(automation, f"{tag} project card menu")
    dom.press_escape(automation)
    dom.wait_selector(automation, "[data-testid=project-card-menu]", f"{tag} project card menu close", absent=True)

    companion_name = "I18n Companion"
    companion_id = dom.create_project(automation, companion_name)
    dom.back_to_projects(automation)
    dom.wait_selector(automation, "[data-testid=project-list]", f"{tag} companion home")
    wait_card_titles(automation, [companion_name, project_name], f"{tag} companion ordering")

    dom.click(automation, f"[data-testid=project-card-pin-{project_id}]")
    wait_for(
        automation,
        f"return document.querySelector('[data-testid=\"project-card-pin-{project_id}\"]')?.getAttribute('aria-pressed')==='true';",
        f"{tag} project pinned",
    )
    dom.wait_selector(automation, "[data-testid=project-section-pinned]", f"{tag} pinned section", visible=True)
    dom.wait_selector(automation, "[data-testid=project-section-unpinned]", f"{tag} unpinned section", visible=True)
    assert dom.text_of(automation, "[data-testid=project-section-pinned-heading]") == expected["section_pinned"]
    assert dom.text_of(automation, "[data-testid=project-section-all-heading]") == expected["section_all"]
    pinned_card = automation.eval(
        f"const p=document.querySelector('[data-testid=\"project-card-pin-{project_id}\"]');"
        "return {aria:p?.getAttribute('aria-label')??'',pressed:p?.getAttribute('aria-pressed')??'',pinned:p?.dataset.pinned??''};"
    )
    assert pinned_card == {
        "aria": expected["unpin_aria"].format(name=project_name),
        "pressed": "true",
        "pinned": "true",
    }, pinned_card
    unpin_tooltip = dom.read_tooltip(
        automation,
        f'[data-testid="project-card-pin-{project_id}"]',
        f"{tag} project card unpin tooltip",
    )
    assert unpin_tooltip == expected["unpin"], unpin_tooltip
    if tag == "en":
        assert_no_cjk(automation, "en pinned sections")
    assert_layout_clean(automation, f"{tag} pinned sections")
    assert_physical_dom_health(
        automation, f"{tag} pinned sections", allow_overlap_pairs=PROJECT_CARD_OVERLAP_PAIRS
    )

    dom.click(automation, f"[data-testid=project-card-more-{project_id}]")
    dom.wait_selector(automation, "[data-testid=project-card-menu]", f"{tag} pinned menu", visible=True)
    pinned_menu = automation.eval(
        "return [...document.querySelectorAll('[data-testid=\"project-card-menu\"] [role=menuitem]')].map(e=>e.textContent.trim());"
    )
    assert pinned_menu == [
        expected["menu_open"],
        expected["unpin"],
        expected["menu_rename"],
        expected["menu_duplicate"],
        expected["menu_delete"],
    ], pinned_menu
    dom.click(automation, "[data-testid=project-context-duplicate]")
    clone_name = f"{project_name} {expected['duplicate_suffix']}"
    clone_id = wait_card_id_by_title(automation, clone_name, f"{tag} duplicate card")
    wait_for(
        automation,
        f"return document.activeElement?.getAttribute('data-testid')==={json.dumps(f'open-project-{clone_id}')};",
        f"{tag} duplicate card focus",
    )
    dom.wait_selector(automation, "[data-testid=project-duplicate-toast]", f"{tag} duplicate toast", visible=True)
    toast = automation.eval(
        "const t=document.querySelector('[data-testid=project-duplicate-toast]');"
        "return {text:(t?.textContent??'').trim(),role:t?.getAttribute('role')??'',"
        "open:(t?.querySelector('[data-testid=project-duplicate-toast-open]')?.textContent??'').trim(),"
        "dismissAria:t?.querySelector('[data-testid=project-duplicate-toast-dismiss]')?.getAttribute('aria-label')??''};"
    )
    assert expected["duplicate_toast"].format(name=clone_name) in toast["text"], toast
    assert toast["role"] == "status", toast
    assert toast["open"] == expected["open_action"], toast
    assert toast["dismissAria"] == expected["toast_dismiss_aria"], toast
    clone_record = dom.mygo_call(automation, "Projects.GetProject", clone_id)
    assert not clone_record.get("pinned_at"), clone_record
    wait_card_titles(automation, [project_name], f"{tag} pinned after duplicate", section="pinned")
    wait_card_titles(automation, [clone_name, companion_name], f"{tag} unpinned after duplicate", section="unpinned")
    if tag == "en":
        assert_no_cjk(automation, "en duplicate toast")
    assert_layout_clean(automation, f"{tag} duplicate toast")
    dom.click(automation, "[data-testid=project-duplicate-toast-dismiss]")
    dom.wait_selector(automation, "[data-testid=project-duplicate-toast]", f"{tag} toast dismissed", absent=True)

    dom.click(automation, f"[data-testid=project-card-more-{clone_id}]")
    dom.wait_selector(automation, "[data-testid=project-card-menu]", f"{tag} clone menu", visible=True)
    dom.click(automation, "[data-testid=project-context-delete]")
    dom.wait_selector(automation, "[data-testid=delete-project-dialog]", f"{tag} delete dialog", visible=True)
    dom.wait_dialog_settled(automation, "[data-testid=delete-project-dialog]", f"{tag} delete dialog settled")
    dialog = automation.eval(
        "const d=document.querySelector('[data-testid=delete-project-dialog]');"
        "return {text:(d?.textContent??'').trim(),"
        "confirm:(d?.querySelector('[data-testid=delete-project-confirm]')?.textContent??'').trim(),"
        "cancel:(d?.querySelector('[data-testid=delete-project-cancel]')?.textContent??'').trim()};"
    )
    assert expected["delete_title"] in dialog["text"], dialog
    assert expected["delete_description"].format(name=clone_name) in dialog["text"], dialog
    assert expected["delete_global_note"] in dialog["text"], dialog
    assert dialog["confirm"] == expected["delete_confirm"], dialog
    assert dialog["cancel"] == expected["delete_cancel"], dialog
    assert automation.eval(
        f"return !!document.querySelector('[data-testid=delete-project-dialog] button[aria-label={json.dumps(expected['delete_close_aria'])}]');"
    ), f"{tag} delete dialog close label"
    if tag == "en":
        assert_no_cjk(automation, "en delete dialog")
    assert_layout_clean(automation, f"{tag} delete dialog")
    assert_physical_dom_health(automation, f"{tag} delete dialog")
    dom.click(automation, "[data-testid=delete-project-confirm]")
    dom.wait_selector(automation, "[data-testid=delete-project-dialog]", f"{tag} delete dialog closed", absent=True)
    wait_for(
        automation,
        f"return !document.querySelector('[data-testid=\"project-card-{clone_id}\"]');",
        f"{tag} clone removed",
    )

    automation.eval(
        "(()=>{const h=window.webkit.messageHandlers.mygo,orig=h.postMessage.bind(h);"
        "window.__e2eReclaimFail={original:orig};"
        "h.postMessage=(msg)=>{try{const p=JSON.parse(msg.slice(msg.indexOf('{')));"
        "if(window.__e2eReclaimFail&&p.m==='Projects.DeleteProject'){"
        "h.postMessage=orig;delete window.__e2eReclaimFail;"
        "window.__mygo.receive([{t:'reply',k:p.k,id:p.id,ok:false,e:'kurobako_err:'+JSON.stringify({code:'project_reclaim_failed'})}]);return;}"
        "}catch{}return orig(msg);};return true;})()"
    )
    try:
        dom.click(automation, f"[data-testid=project-card-more-{companion_id}]")
        dom.wait_selector(automation, "[data-testid=project-card-menu]", f"{tag} companion menu", visible=True)
        dom.click(automation, "[data-testid=project-context-delete]")
        dom.wait_selector(automation, "[data-testid=delete-project-dialog]", f"{tag} companion delete dialog", visible=True)
        dom.click(automation, "[data-testid=delete-project-confirm]")
        dom.wait_selector(
            automation, "[data-testid=delete-project-dialog]", f"{tag} companion delete dialog closed", absent=True
        )
        dom.wait_selector(automation, "[data-testid=project-reclaim-warning]", f"{tag} reclaim warning", visible=True)
        banner = automation.eval(
            "const b=document.querySelector('[data-testid=project-reclaim-warning]');"
            "return {text:(b?.textContent??'').trim(),dismissAria:b?.querySelector('[data-testid=project-reclaim-warning-dismiss]')?.getAttribute('aria-label')??''};"
        )
        assert banner["text"] == expected["reclaim_warning"], banner
        assert banner["dismissAria"] == expected["reclaim_warning_dismiss_aria"], banner
        wait_for(
            automation,
            f"return !document.querySelector('[data-testid=\"project-card-{companion_id}\"]');",
            f"{tag} companion removed after reclaim failure",
        )
        if tag == "en":
            assert_no_cjk(automation, "en reclaim warning")
        assert_layout_clean(automation, f"{tag} reclaim warning")
        dom.click(automation, "[data-testid=project-reclaim-warning-dismiss]")
        dom.wait_selector(
            automation, "[data-testid=project-reclaim-warning]", f"{tag} reclaim warning dismissed", absent=True
        )
    finally:
        automation.eval(
            "if(window.__e2eReclaimFail){window.webkit.messageHandlers.mygo.postMessage=window.__e2eReclaimFail.original;delete window.__e2eReclaimFail;}return true;"
        )
    dom.mygo_call(automation, "Projects.DeleteProject", companion_id)

    dom.click(automation, f"[data-testid=project-card-pin-{project_id}]")
    wait_for(
        automation,
        f"return document.querySelector('[data-testid=\"project-card-pin-{project_id}\"]')?.getAttribute('aria-pressed')==='false';",
        f"{tag} project unpinned",
    )
    dom.wait_selector(automation, "[data-testid=project-section-pinned]", f"{tag} pinned section hidden", absent=True)
    dom.wait_selector(
        automation, "[data-testid=project-section-all-heading]", f"{tag} all heading hidden", absent=True
    )
    assert not dom.mygo_call(automation, "Projects.GetProject", project_id).get("pinned_at")
    if tag == "en":
        assert_no_cjk(automation, "en final project home")
    assert_layout_clean(automation, f"{tag} final project home")
    assert_physical_dom_health(
        automation, f"{tag} final project home", allow_overlap_pairs=PROJECT_CARD_OVERLAP_PAIRS
    )


def verify_project_delete_blocked_i18n(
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
        "const d=document.querySelector('[data-testid=delete-project-dialog]');"
        "return {blocked:(document.querySelector('[data-testid=delete-project-blocked]')?.textContent??'').trim(),"
        "confirm:!!document.querySelector('[data-testid=delete-project-confirm]'),"
        "open:(document.querySelector('[data-testid=delete-project-open]')?.textContent??'').trim(),"
        "dialog:!!d};"
    )
    assert state["dialog"] and not state["confirm"], state
    assert state["blocked"] == expected["delete_blocked"], state
    assert state["open"] == expected["delete_open"], state
    if tag == "en":
        assert_no_cjk(automation, "en delete blocked dialog")
    assert_layout_clean(automation, f"{tag} delete blocked dialog")
    assert_physical_dom_health(automation, f"{tag} delete blocked dialog")
    dom.click(automation, "[data-testid=delete-project-open]")
    dom.wait_selector(automation, "[data-testid=delete-project-dialog]", f"{tag} blocked dialog closed", absent=True)
    wait_for(
        automation,
        f"return document.querySelector('[data-testid=\"workspace\"]')?.dataset.projectId==={json.dumps(project_id)};",
        f"{tag} blocked open project workspace",
    )


def _assert_localized_value(
    actual: str, expected: dict[str, Any], key: str, label: str
) -> None:
    if expected.get("pseudo"):
        if not (actual.startswith("[") and actual.endswith("]")):
            raise AssertionError(f"{label} is not pseudo-localized: {actual!r}")
        return
    want = expected[key]
    if actual != want:
        raise AssertionError(f"{label} = {actual!r}, want {want!r}")


def verify_canvas_minimap_i18n(
    automation: Automation, tag: str, expected: dict[str, Any], *, label_suffix: str = ""
) -> None:
    scope = f"{tag}{label_suffix}"
    toggle_selector = "[data-testid=canvas-minimap-toggle]"
    minimap_selector = "[data-testid=canvas-minimap]"
    collapse_selector = "[data-testid=canvas-minimap-collapse]"
    dom.wait_selector(automation, toggle_selector, f"{scope} minimap toggle", visible=True)
    dom.wait_selector(automation, minimap_selector, f"{scope} minimap region", visible=True)
    state = automation.eval(
        f"const t=document.querySelector({json.dumps(toggle_selector)});"
        f"const m=document.querySelector({json.dumps(minimap_selector)});"
        f"const b=document.querySelector({json.dumps(collapse_selector)});"
        "return {toggleAria:t?.getAttribute('aria-label')??'',pressed:t?.getAttribute('aria-pressed')??'',"
        "role:m?.getAttribute('role')??'',aria:m?.getAttribute('aria-label')??'',"
        "collapseAria:b?.getAttribute('aria-label')??'',collapseTitle:b?.getAttribute('title')??'',"
        "collapseText:b?.textContent??''};"
    )
    assert state["pressed"] == "true" and state["role"] == "region", (scope, state)
    _assert_localized_value(
        state["toggleAria"], expected, "canvas_minimap_toggle_aria", f"{scope} minimap toggle aria"
    )
    _assert_localized_value(
        state["aria"], expected, "canvas_minimap_aria", f"{scope} minimap aria"
    )
    _assert_localized_value(
        state["collapseAria"],
        expected,
        "canvas_minimap_collapse_aria",
        f"{scope} minimap collapse aria",
    )
    _assert_localized_value(
        state["collapseTitle"],
        expected,
        "canvas_minimap_collapse_aria",
        f"{scope} minimap collapse title",
    )
    assert state["collapseText"] == "", (scope, state)
    toggle_tooltip = dom.read_tooltip(
        automation, toggle_selector, f"{scope} minimap toggle tooltip"
    )
    _assert_localized_value(
        toggle_tooltip, expected, "canvas_minimap_toggle_title", f"{scope} minimap toggle tooltip"
    )
    if tag != "zh-Hans":
        assert_no_cjk(automation, f"{scope} canvas minimap")
    assert_layout_clean(automation, f"{scope} canvas minimap")
    assert_physical_dom_health(automation, f"{scope} canvas minimap")

def verify_canvas_search_i18n(
    automation: Automation, tag: str, expected: dict[str, Any]
) -> None:
    before_count = dom.count(automation, ".react-flow__node")
    node_id = dom.add_node(automation, "image")
    wait_for(
        automation,
        f"return document.querySelectorAll('.react-flow__node').length==={before_count + 1};",
        f"{tag} canvas search fixture node",
    )
    node_name = str(dom.get_node(automation, node_id)["name"])
    assert node_name, node_id

    dom.wait_selector(
        automation, "[data-testid=canvas-search-trigger]", f"{tag} canvas search trigger", visible=True
    )
    trigger_aria = automation.eval(
        "return document.querySelector('[data-testid=canvas-search-trigger]')?.getAttribute('aria-label')??'';"
    )
    _assert_localized_value(
        trigger_aria, expected, "canvas_search_trigger_aria", f"{tag} canvas search trigger aria"
    )
    trigger_tooltip = dom.read_tooltip(
        automation, "[data-testid=canvas-search-trigger]", f"{tag} canvas search trigger tooltip"
    )
    _assert_localized_value(
        trigger_tooltip, expected, "canvas_search_trigger_title", f"{tag} canvas search trigger tooltip"
    )

    dom.real_click(automation, "[data-testid=canvas-search-trigger]")
    dom.wait_selector(automation, "[data-testid=canvas-search-bar]", f"{tag} canvas search bar", visible=True)
    wait_for(
        automation,
        "return document.activeElement?.getAttribute('data-testid')==='canvas-search-input';",
        f"{tag} canvas search input focus",
    )
    labels = automation.eval(
        "return {bar:document.querySelector('[data-testid=canvas-search-bar]')?.getAttribute('aria-label')??'',"
        "inputAria:document.querySelector('[data-testid=canvas-search-input]')?.getAttribute('aria-label')??'',"
        "placeholder:document.querySelector('[data-testid=canvas-search-input]')?.getAttribute('placeholder')??'',"
        "prev:document.querySelector('[data-testid=canvas-search-prev]')?.getAttribute('aria-label')??'',"
        "next:document.querySelector('[data-testid=canvas-search-next]')?.getAttribute('aria-label')??'',"
        "close:document.querySelector('[data-testid=canvas-search-close]')?.getAttribute('aria-label')??''};"
    )
    for key, field, label in (
        ("canvas_search_bar_aria", "bar", "bar aria"),
        ("canvas_search_input_aria", "inputAria", "input aria"),
        ("canvas_search_input_placeholder", "placeholder", "input placeholder"),
        ("canvas_search_prev_aria", "prev", "previous aria"),
        ("canvas_search_next_aria", "next", "next aria"),
        ("canvas_search_close_aria", "close", "close aria"),
    ):
        _assert_localized_value(labels[field], expected, key, f"{tag} canvas search {label}")

    dom.set_input(automation, "canvas-search-input", "no-such-node-name-i18n")
    wait_for(
        automation,
        "return document.querySelector('[data-testid=canvas-search-count]')?.textContent.trim()==='0 / 0';",
        f"{tag} canvas search zero count",
    )
    zero_state = automation.eval(
        "return {status:document.querySelector('[data-testid=canvas-search-status]')?.textContent.trim()??'',"
        "prevDisabled:document.querySelector('[data-testid=canvas-search-prev]')?.disabled??null,"
        "nextDisabled:document.querySelector('[data-testid=canvas-search-next]')?.disabled??null};"
    )
    _assert_localized_value(
        zero_state["status"], expected, "canvas_search_status_empty", f"{tag} canvas search zero status"
    )
    assert zero_state["prevDisabled"] is True and zero_state["nextDisabled"] is True, zero_state
    if tag != "zh-Hans":
        assert_no_cjk(automation, f"{tag} canvas search zero state")
    assert_layout_clean(automation, f"{tag} canvas search zero state")

    dom.set_input(automation, "canvas-search-input", node_name)
    wait_for(
        automation,
        "return document.querySelector('[data-testid=canvas-search-count]')?.textContent.trim()==='1 / 1';",
        f"{tag} canvas search single count",
    )
    match_state = automation.eval(
        "const bar=document.querySelector('[data-testid=canvas-search-bar]');"
        "return {status:document.querySelector('[data-testid=canvas-search-status]')?.textContent.trim()??'',"
        "prevDisabled:document.querySelector('[data-testid=canvas-search-prev]')?.disabled??null,"
        "nextDisabled:document.querySelector('[data-testid=canvas-search-next]')?.disabled??null,"
        "inputWidth:document.querySelector('[data-testid=canvas-search-input]')?.getBoundingClientRect().width??0,"
        "barScrollWidth:bar?.scrollWidth??0,barClientWidth:bar?.clientWidth??0};"
    )
    _assert_localized_value(
        match_state["status"], expected, "canvas_search_status_match", f"{tag} canvas search match status"
    )
    assert match_state["prevDisabled"] is False and match_state["nextDisabled"] is False, match_state
    assert match_state["inputWidth"] > 100, match_state
    assert match_state["barScrollWidth"] <= match_state["barClientWidth"] + 1, match_state
    prev_tooltip = dom.read_tooltip(
        automation, "[data-testid=canvas-search-prev]", f"{tag} canvas search previous tooltip"
    )
    _assert_localized_value(
        prev_tooltip, expected, "canvas_search_prev_title", f"{tag} canvas search previous tooltip"
    )
    next_tooltip = dom.read_tooltip(
        automation, "[data-testid=canvas-search-next]", f"{tag} canvas search next tooltip"
    )
    _assert_localized_value(
        next_tooltip, expected, "canvas_search_next_title", f"{tag} canvas search next tooltip"
    )
    if tag != "zh-Hans":
        assert_no_cjk(automation, f"{tag} canvas search bar")
    assert_canvas_search_bar_layout_clean(automation, f"{tag} canvas search bar")

    dom.click(automation, "[data-testid=canvas-search-close]")
    dom.wait_selector(automation, "[data-testid=canvas-search-bar]", f"{tag} canvas search bar closed", absent=True)
    dom.flush_pending(automation)


def verify_canvas_redo_i18n(
    automation: Automation, tag: str, expected: dict[str, Any], project: str
) -> None:
    if dom.exists(automation, "[data-testid=node-configuration-dock]"):
        dom.close_config(automation)
    before_count = dom.count(automation, ".react-flow__node")
    node_id = dom.add_node(automation, "image")
    wait_for(
        automation,
        f"return document.querySelectorAll('.react-flow__node').length==={before_count + 1};",
        f"{tag} canvas redo fixture node",
    )
    dom.wait_selector(automation, "[data-testid=add-image]", f"{tag} add image menu closed", absent=True)
    node_name = str(dom.get_node(automation, node_id)["name"])
    assert node_name, node_id
    original = next(
        entry
        for entry in dom.mygo_call(automation, "Projects.GetCanvas", project)["nodes"]
        if entry["node"]["id"] == node_id
    )
    target_x, target_y, target_z = original["x"] + 140, original["y"] + 90, original["z_index"] + 5
    dom.mygo_call(
        automation,
        "Projects.UpdateNodePositions",
        project,
        [{"id": node_id, "x": target_x, "y": target_y, "z_index": target_z}],
    )
    dom.flush_pending(automation)
    wait_for(
        automation,
        f"const m=new DOMMatrixReadOnly(getComputedStyle(document.querySelector('[data-id=\"{node_id}\"]')).transform);"
        f"return Math.abs(m.m41-{target_x})<0.5&&Math.abs(m.m42-{target_y})<0.5;",
        f"{tag} redo fixture move",
    )
    dom.canvas_key(automation, "z", control=True)
    wait_for(
        automation,
        f"const s=await window.mygo.call('Undo.State',{json.dumps(project)});"
        "return s.can_redo===true&&s.redo_depth>=1&&s.next_redo_kind==='move_nodes';",
        f"{tag} move pushed to redo stack",
    )
    wait_for(
        automation,
        "const n=document.querySelector('[data-testid=canvas-notice]');return n?.tagName==='BUTTON';",
        f"{tag} undo notice before redo",
    )
    undo_text = dom.text_of(automation, "[data-testid=canvas-notice]")
    dom.canvas_key(automation, "y", control=True)
    want_redo = (
        f"{expected['redo_summary_prefix']}{node_name} · {expected['redo_move_action']}"
        if not expected.get("pseudo")
        else ""
    )
    if expected.get("pseudo"):
        wait_for(
            automation,
            f"const n=document.querySelector('[data-testid=canvas-notice]'),t=(n?.textContent??'').trim();"
            f"return n?.tagName==='BUTTON'&&t!=={json.dumps(undo_text)}&&t.startsWith('[')&&t.endsWith(']');",
            f"{tag} redo notice pill",
        )
    else:
        wait_for(
            automation,
            f"const n=document.querySelector('[data-testid=canvas-notice]');"
            f"return n?.tagName==='BUTTON'&&(n.textContent??'').trim()==={json.dumps(want_redo)};",
            f"{tag} redo notice pill",
        )
    notice_text = dom.text_of(automation, "[data-testid=canvas-notice]")
    if expected.get("pseudo"):
        assert notice_text.startswith("[") and notice_text.endswith("]"), notice_text
    else:
        assert notice_text == want_redo, (notice_text, want_redo)
    geometry = automation.eval(
        "const n=document.querySelector('[data-testid=canvas-notice]'),r=n.getBoundingClientRect();"
        "return {left:r.left,right:r.right,top:r.top,bottom:r.bottom,width:r.width,height:r.height,"
        "scrollWidth:n.scrollWidth,clientWidth:n.clientWidth,vw:innerWidth,vh:innerHeight};"
    )
    assert (
        geometry["width"] > 0
        and geometry["height"] > 0
        and geometry["left"] >= -0.5
        and geometry["right"] <= geometry["vw"] + 0.5
        and geometry["top"] >= -0.5
        and geometry["bottom"] <= geometry["vh"] + 0.5
        and geometry["scrollWidth"] <= geometry["clientWidth"] + 1
    ), geometry
    if tag != "zh-Hans":
        assert_no_cjk(automation, f"{tag} canvas redo notice")
    dom.click(automation, "[data-testid=zoom-fit]")
    wait_for(
        automation,
        "const labels=[...document.querySelectorAll('[data-testid^=node-name-label-floating-]')];"
        "return labels.every(el=>{const r=el.getBoundingClientRect();"
        "return r.left>=-0.5&&r.top>=-0.5&&r.right<=innerWidth+0.5&&r.bottom<=innerHeight+0.5;});",
        f"{tag} canvas redo notice layout fit",
    )
    assert_layout_clean(automation, f"{tag} canvas redo notice")

    dom.canvas_key(automation, "y", control=True)
    wait_for(
        automation,
        "const n=document.querySelector('[data-testid=canvas-notice]');return n?.getAttribute('role')==='status';",
        f"{tag} empty redo notice",
    )
    empty_text = dom.text_of(automation, "[data-testid=canvas-notice]")
    if expected.get("pseudo"):
        assert empty_text.startswith("[") and empty_text.endswith("]"), empty_text
    else:
        assert empty_text == expected["nothing_to_redo"], (empty_text, expected["nothing_to_redo"])
    if tag != "zh-Hans":
        assert_no_cjk(automation, f"{tag} empty redo notice")
    assert_layout_clean(automation, f"{tag} empty redo notice")
    dom.flush_pending(automation)


def _verify_connection_visibility_trigger(
    automation: Automation, tag: str, expected: dict[str, Any], mode: str, label: str
) -> None:
    dom.wait_selector(
        automation,
        "[data-testid=canvas-connection-visibility-trigger]",
        f"{tag} connection visibility trigger",
        visible=True,
    )
    actual = automation.eval(
        "return document.querySelector('[data-testid=canvas-connection-visibility-trigger]')?.getAttribute('aria-label')??'';"
    )
    _assert_localized_value(
        actual, expected, f"canvas_connection_visibility_trigger_{mode}", f"{tag} connection visibility trigger ({label})"
    )


def verify_canvas_connection_visibility_i18n(
    automation: Automation, tag: str, expected: dict[str, Any]
) -> None:
    _verify_connection_visibility_trigger(automation, tag, expected, "all", "all")
    trigger_tooltip = dom.read_tooltip(
        automation,
        "[data-testid=canvas-connection-visibility-trigger]",
        f"{tag} connection visibility trigger tooltip",
    )
    _assert_localized_value(
        trigger_tooltip,
        expected,
        "canvas_connection_visibility_trigger_all",
        f"{tag} connection visibility trigger tooltip",
    )
    dom.real_click(automation, "[data-testid=canvas-connection-visibility-trigger]")
    dom.wait_selector(
        automation, "[data-testid=canvas-connection-visibility-menu]", f"{tag} connection visibility menu", visible=True
    )
    menu = automation.eval(
        "const m=document.querySelector('[data-testid=canvas-connection-visibility-menu]');"
        "return {aria:m?.getAttribute('aria-label')??'',"
        "items:[...m?.querySelectorAll('[role=menuitemradio]')??[]].map(e=>({text:(e.textContent??'').trim(),checked:e.getAttribute('aria-checked')??''}))};"
    )
    _assert_localized_value(
        menu["aria"], expected, "canvas_connection_visibility_trigger_all", f"{tag} connection visibility menu aria"
    )
    assert [item["checked"] for item in menu["items"]] == ["true", "false", "false"], menu
    for item, key in zip(
        menu["items"],
        ("canvas_connection_visibility_all", "canvas_connection_visibility_focused", "canvas_connection_visibility_hidden"),
        strict=True,
    ):
        _assert_localized_value(item["text"], expected, key, f"{tag} connection visibility option {key}")
    if tag != "zh-Hans":
        assert_no_cjk(automation, f"{tag} connection visibility menu")
    assert_layout_clean(automation, f"{tag} connection visibility menu")

    dom.real_click(automation, "[data-testid=canvas-connection-visibility-focused]")
    dom.wait_selector(
        automation, "[data-testid=canvas-connection-visibility-menu]", f"{tag} visibility menu closed", absent=True
    )
    _verify_connection_visibility_trigger(automation, tag, expected, "focused", "focused")
    assert_layout_clean(automation, f"{tag} connection visibility focused trigger")

    dom.real_click(automation, "[data-testid=canvas-connection-visibility-trigger]")
    dom.wait_selector(
        automation, "[data-testid=canvas-connection-visibility-menu]", f"{tag} visibility menu reopen", visible=True
    )
    menu_aria = automation.eval(
        "return document.querySelector('[data-testid=canvas-connection-visibility-menu]')?.getAttribute('aria-label')??'';"
    )
    _assert_localized_value(
        menu_aria, expected, "canvas_connection_visibility_trigger_focused", f"{tag} focused visibility menu aria"
    )
    dom.real_click(automation, "[data-testid=canvas-connection-visibility-hidden]")
    dom.wait_selector(
        automation, "[data-testid=canvas-connection-visibility-menu]", f"{tag} visibility menu closed again", absent=True
    )
    _verify_connection_visibility_trigger(automation, tag, expected, "hidden", "hidden")
    assert_layout_clean(automation, f"{tag} connection visibility hidden trigger")

    dom.real_click(automation, "[data-testid=canvas-connection-visibility-trigger]")
    dom.wait_selector(
        automation, "[data-testid=canvas-connection-visibility-menu]", f"{tag} visibility menu final open", visible=True
    )
    menu_final = automation.eval(
        "const m=document.querySelector('[data-testid=canvas-connection-visibility-menu]');"
        "return {aria:m?.getAttribute('aria-label')??'',"
        "checked:[...m?.querySelectorAll('[role=menuitemradio]')??[]].map(e=>e.getAttribute('aria-checked')??'')};"
    )
    _assert_localized_value(
        menu_final["aria"], expected, "canvas_connection_visibility_trigger_hidden", f"{tag} hidden visibility menu aria"
    )
    assert menu_final["checked"] == ["false", "false", "true"], menu_final
    assert_layout_clean(automation, f"{tag} connection visibility hidden menu")
    dom.real_click(automation, "[data-testid=canvas-connection-visibility-all]")
    dom.wait_selector(
        automation, "[data-testid=canvas-connection-visibility-menu]", f"{tag} visibility menu final closed", absent=True
    )
    _verify_connection_visibility_trigger(automation, tag, expected, "all", "restored")
    dom.flush_pending(automation)


def assert_canvas_search_bar_layout_clean(automation: Automation, label: str) -> None:
    violations = automation.eval(
        r"""
        const bar = document.querySelector("[data-testid=canvas-search-bar]");
        if (!bar) return [{kind: "search-bar-missing"}];
        const violations = [];
        if (document.documentElement.scrollWidth > innerWidth + 1 || document.body.scrollWidth > innerWidth + 1) {
          violations.push({kind: "document-horizontal-overflow", doc: document.documentElement.scrollWidth, body: document.body.scrollWidth, vw: innerWidth});
        }
        const rect = bar.getBoundingClientRect();
        if (rect.left < -0.5 || rect.right > innerWidth + 0.5 || rect.top < -0.5 || rect.bottom > innerHeight + 0.5) {
          violations.push({kind: "search-bar-out-of-viewport", rect});
        }
        if (bar.scrollWidth > bar.clientWidth + 1) {
          violations.push({kind: "search-bar-overflow", sw: bar.scrollWidth, cw: bar.clientWidth});
        }
        for (const el of bar.querySelectorAll("*")) {
          if (["INPUT", "TEXTAREA", "SELECT", "BR", "SCRIPT", "STYLE"].includes(el.tagName)) continue;
          if (el.closest("svg") || el.classList.contains("sr-only")) continue;
          const r = el.getBoundingClientRect();
          if (r.width <= 2 || r.height <= 2) continue;
          if (r.left < rect.left - 0.5 || r.right > rect.right + 0.5) {
            violations.push({kind: "search-bar-child-out", tag: el.tagName, testid: el.getAttribute("data-testid") || ""});
          }
          const text = (el.innerText || "").trim();
          if (text && el.scrollWidth > el.clientWidth + 1 && el.clientWidth > 2) {
            violations.push({kind: "search-bar-text-clip", tag: el.tagName, sw: el.scrollWidth, cw: el.clientWidth, text});
          }
        }
        for (const button of bar.querySelectorAll("button")) {
          const r = button.getBoundingClientRect();
          if (r.width <= 0 || r.height <= 0 || r.left < rect.left - 0.5 || r.right > rect.right + 0.5) {
            violations.push({kind: "search-bar-button-clipped", testid: button.getAttribute("data-testid") || ""});
          }
        }
        return violations.slice(0, 30);
        """
    )
    if violations:
        raise AssertionError(f"canvas search bar layout overflow on {label}: {violations}")


def _assert_branch_text(actual: str, expected: dict[str, Any], parts: tuple[str, ...], label: str) -> None:
    if expected.get("pseudo"):
        if not (actual.startswith("[") and actual.endswith("]")):
            raise AssertionError(f"{label} is not pseudo-localized: {actual!r}")
        return
    for key in parts:
        want = expected[key]
        if want not in actual:
            raise AssertionError(f"{label} = {actual!r}, missing {want!r}")
    if "()" in actual or "（）" in actual:
        raise AssertionError(f"{label} contains empty parentheses: {actual!r}")


def verify_version_branch_i18n(
    automation: Automation, tag: str, expected: dict[str, Any], pid: int, temp_path: Path
) -> None:
    if dom.exists(automation, "[data-testid=node-configuration-dock]"):
        dom.close_config(automation)
    dom.click(automation, "[data-testid=zoom-level]")
    wait_for(
        automation,
        "const w=document.querySelector('[data-testid=workspace]');return Math.abs(Number(w.dataset.viewportZoom)-1)<0.01;",
        f"{tag} branch zoom reset",
    )
    src_node = dom.add_node_at(automation, "image", 240, 160)
    spare_node = dom.add_node_at(automation, "image", 560, 160)
    asset_1 = dom.import_node_media(automation, src_node, write_png(temp_path / f"branch-i18n-{tag}-1.png", 320, 180, (70, 120, 170)))
    asset_2 = dom.import_node_media(automation, spare_node, write_png(temp_path / f"branch-i18n-{tag}-2.png", 320, 180, (120, 90, 150)))
    versions = db.insert_generation_versions(db.database_path_for_pid(pid), src_node, [asset_1, asset_2])
    dom.mygo_call(automation, "Nodes.SelectNodeVersion", src_node, versions[1]["id"])
    wait_for(
        automation,
        f"return Boolean(document.querySelector('[data-testid=version-trigger-{src_node}]'));",
        f"{tag} branch version trigger",
    )
    dom.click(automation, f"[data-testid=version-trigger-{src_node}]")
    dom.wait_selector(automation, f"[data-testid=version-strip-{src_node}]", f"{tag} branch version strip")

    v1_sel = f'[data-testid=version-strip-{src_node}] [data-version-id="{versions[0]["id"]}"]'
    res = automation.eval(
        f"const t=document.querySelector({json.dumps(v1_sel)});if(!t)throw new Error('missing branch menu target');"
        "const f=t.querySelector('.version-thumbnail-select')||t;f.focus();"
        "const ev=new KeyboardEvent('keydown',{key:'F10',code:'F10',shiftKey:true,bubbles:true,cancelable:true});"
        "t.dispatchEvent(ev);return ev.defaultPrevented;"
    )
    assert res, (tag, res)
    dom.wait_selector(automation, "[data-testid=version-context-menu]", f"{tag} version context menu", visible=True)
    dom.wait_dialog_settled(automation, "[data-testid=version-context-menu]", f"{tag} version menu settled")
    branch_item_text = dom.text_of(automation, "[data-testid=version-context-branch]")
    _assert_branch_text(branch_item_text, expected, ("branch_version",), f"{tag} version context branch item")
    if tag != "zh-Hans":
        assert_no_cjk(automation, f"{tag} version context menu")
    assert_layout_clean(automation, f"{tag} version context menu")

    dom.click(automation, "[data-testid=version-context-branch]")
    wait_for(
        automation,
        "const n=document.querySelector('[data-testid=canvas-notice]');return n?.tagName==='BUTTON';",
        f"{tag} menu branch notice",
    )
    menu_notice = dom.text_of(automation, "[data-testid=canvas-notice]")
    _assert_branch_text(
        menu_notice,
        expected,
        ("branch_created_prefix", "branch_detail_separator", "branch_fallback_missing"),
        f"{tag} menu branch notice",
    )
    if tag != "zh-Hans":
        assert_no_cjk(automation, f"{tag} menu branch notice")
    assert_layout_clean(automation, f"{tag} menu branch notice")

    res = automation.eval(
        f"const t=document.querySelector({json.dumps(v1_sel)});if(!t)throw new Error('missing preview menu target');"
        "const f=t.querySelector('.version-thumbnail-select')||t;f.focus();"
        "const ev=new KeyboardEvent('keydown',{key:'F10',code:'F10',shiftKey:true,bubbles:true,cancelable:true});"
        "t.dispatchEvent(ev);return ev.defaultPrevented;"
    )
    assert res, (tag, res)
    dom.wait_selector(automation, "[data-testid=version-context-preview]", f"{tag} preview menu item", visible=True)
    dom.click(automation, "[data-testid=version-context-preview]")
    dom.wait_selector(automation, "[data-testid=viewer-branch-version]", f"{tag} viewer branch button", visible=True)
    viewer_button_text = dom.text_of(automation, "[data-testid=viewer-branch-version]")
    _assert_branch_text(viewer_button_text, expected, ("branch_version",), f"{tag} viewer branch button")
    if tag != "zh-Hans":
        assert_no_cjk(automation, f"{tag} viewer branch footer")
    assert_layout_clean(automation, f"{tag} viewer branch footer")

    dom.click(automation, "[data-testid=viewer-branch-version]")
    dom.wait_selector(automation, "[data-testid=viewer-branch-feedback]", f"{tag} viewer branch feedback", visible=True)
    viewer_feedback = dom.text_of(automation, "[data-testid=viewer-branch-feedback]")
    _assert_branch_text(
        viewer_feedback,
        expected,
        ("branch_created_prefix", "branch_detail_separator", "branch_fallback_missing"),
        f"{tag} viewer branch feedback",
    )
    if tag != "zh-Hans":
        assert_no_cjk(automation, f"{tag} viewer branch feedback")
    assert_layout_clean(automation, f"{tag} viewer branch feedback")

    dom.press_escape(automation, "[data-testid=media-viewer]")
    dom.wait_selector(automation, "[data-testid=media-viewer]", f"{tag} viewer closed", absent=True)
    wait_for(
        automation,
        "const n=document.querySelector('[data-testid=canvas-notice]');return n?.tagName==='BUTTON';",
        f"{tag} viewer branch handoff notice",
    )
    handoff_notice = dom.text_of(automation, "[data-testid=canvas-notice]")
    _assert_branch_text(
        handoff_notice,
        expected,
        ("branch_created_prefix", "branch_detail_separator", "branch_fallback_missing"),
        f"{tag} viewer branch handoff notice",
    )
    if tag != "zh-Hans":
        assert_no_cjk(automation, f"{tag} viewer branch handoff notice")
    assert_layout_clean(automation, f"{tag} viewer branch handoff notice")

    dom.press_escape(automation, ".ticket-canvas")
    dom.flush_pending(automation)


def assert_batch_export_layout_clean(automation: Automation, label: str) -> None:
    violations = automation.eval(
        r"""
        const dialog = document.querySelector("[data-testid=batch-export-dialog]");
        if (!dialog) return [{kind: "dialog-missing"}];
        const violations = [];
        const visible = (el) => {
          if (!el || !el.getClientRects().length) return false;
          const style = getComputedStyle(el);
          return style.display !== "none" && style.visibility !== "hidden";
        };
        if (document.documentElement.scrollWidth > innerWidth + 1 || document.body.scrollWidth > innerWidth + 1) {
          violations.push({kind: "document-horizontal-overflow", doc: document.documentElement.scrollWidth, body: document.body.scrollWidth, vw: innerWidth});
        }
        const dr = dialog.getBoundingClientRect();
        if (dr.left < -0.5 || dr.right > innerWidth + 0.5 || dr.top < -0.5 || dr.bottom > innerHeight + 0.5) {
          violations.push({kind: "dialog-out-of-viewport", rect: {l: dr.left, r: dr.right, t: dr.top, b: dr.bottom}, vw: innerWidth, vh: innerHeight});
        }
        if (dialog.scrollWidth > dialog.clientWidth + 1) {
          violations.push({kind: "dialog-horizontal-overflow", sw: dialog.scrollWidth, cw: dialog.clientWidth});
        }
        for (const body of dialog.querySelectorAll("[data-testid=batch-export-list], [data-testid=batch-export-result]")) {
          if (visible(body) && body.scrollWidth > body.clientWidth + 1) {
            violations.push({kind: "body-horizontal-overflow", testid: body.getAttribute("data-testid"), sw: body.scrollWidth, cw: body.clientWidth});
          }
          const parent = body.parentElement;
          if (parent && visible(parent) && parent.scrollWidth > parent.clientWidth + 1) {
            violations.push({kind: "scroll-parent-overflow", testid: body.getAttribute("data-testid"), sw: parent.scrollWidth, cw: parent.clientWidth});
          }
        }
        const inScrollable = (el) => Boolean(el.closest("[data-testid=batch-export-list], [data-testid=batch-export-result]"));
        const chromeControls = [];
        for (const el of dialog.querySelectorAll("button, [role=tab], [data-testid^=batch-export-dup-]")) {
          if (!visible(el)) continue;
          const r = el.getBoundingClientRect();
          if (r.width <= 0 || r.height <= 0) {
            violations.push({kind: "control-collapsed", testid: el.getAttribute("data-testid") || "", text: (el.innerText || "").trim()});
            continue;
          }
          const scrollable = inScrollable(el);
          if (r.left < dr.left - 0.5 || r.right > dr.right + 0.5 || (!scrollable && (r.top < dr.top - 0.5 || r.bottom > dr.bottom + 0.5))) {
            violations.push({kind: "control-outside-dialog", testid: el.getAttribute("data-testid") || "", text: (el.innerText || "").trim(), rect: {l: r.left, r: r.right, t: r.top, b: r.bottom}, dr: {l: dr.left, r: dr.right, t: dr.top, b: dr.bottom}});
          }
          const text = (el.innerText || "").trim();
          if (text) {
            const overflowSelf = el.scrollWidth > el.clientWidth + 1 && el.clientWidth > 2;
            const overflowChild = [...el.querySelectorAll("*")].some(
              (c) => visible(c) && (c.innerText || "").trim() && c.scrollWidth > c.clientWidth + 1 && c.clientWidth > 2
            );
            if (overflowSelf || overflowChild) {
              violations.push({kind: "control-text-clipped", testid: el.getAttribute("data-testid") || "", text, sw: el.scrollWidth, cw: el.clientWidth});
            }
          }
          if (!scrollable) chromeControls.push({el, r, testid: el.getAttribute("data-testid") || "", text});
        }
        for (let i = 0; i < chromeControls.length; i++) {
          for (let j = i + 1; j < chromeControls.length; j++) {
            const a = chromeControls[i], b = chromeControls[j];
            if (a.el.contains(b.el) || b.el.contains(a.el)) continue;
            const ox = Math.min(a.r.right, b.r.right) - Math.max(a.r.left, b.r.left);
            const oy = Math.min(a.r.bottom, b.r.bottom) - Math.max(a.r.top, b.r.top);
            if (ox > 1 && oy > 1) {
              violations.push({kind: "control-overlap", a: a.testid || a.text, b: b.testid || b.text, ox, oy});
            }
          }
        }
        return violations.slice(0, 30);
        """
    )
    if violations:
        raise AssertionError(f"batch export layout overflow on {label}: {violations}")
    assert_physical_dom_health(automation, label)


def verify_batch_export_i18n(
    automation: Automation,
    tag: str,
    expected: dict[str, Any],
    provider_id: str,
    temp_path: Path,
    *,
    existing_project_id: str | None = None,
    return_to_project_id: str | None = None,
    label_suffix: str = "",
) -> None:
    if dom.exists(automation, "[data-testid=node-configuration-dock]"):
        dom.close_config(automation)
    if dom.exists(automation, "[data-testid=media-viewer]"):
        dom.close_viewer(automation)

    project_id = existing_project_id or dom.create_project(automation, "Batch Export I18n")
    dom.wait_for_saved(automation)
    scope = f"{tag}{label_suffix}"
    slug = scope.lower().replace(" ", "-")
    try:
        img_path = write_png(temp_path / f"i18n-exp-{slug}.png", 12, 8, (80, 140, 180))
        img_a = dom.add_node_at(automation, "image", 140, 140)
        asset_a = dom.import_node_media(automation, img_a, img_path)
        automation.eval(
            f"await window.mygo.call('Assets.RecordAssetMetadata', {{asset_id:{json.dumps(asset_a)},project_id:{json.dumps(project_id)},"
            f"provider_id:{json.dumps(provider_id)},model_id:'image-01',input_mode:'text-to-image',"
            "prompt:[{type:'text',text:'i18n batch export'}],params_json:'{}',created_at:0,inputs:[]});return true;"
        )
        dom.rename_node(automation, img_a, "Export A")
        img_dup = str(
            dom.mygo_call(automation, "Projects.CreateCanvasNodeFromAsset", project_id, asset_a, 420, 140)["node"]["id"]
        )
        dom.wait_selector(automation, f'[data-id="{img_dup}"]', f"{scope} batch export dup node")
        dom.rename_node(automation, img_dup, "Export A Dup")

        txt_node = dom.add_node_at(automation, "text", 140, 340)
        dom.open_text_editor(automation, txt_node)
        dom.type_in_editor(automation, "Export script line")
        dom.close_text_editor(automation)
        dom.flush_pending(automation)
        dom.rename_node(automation, txt_node, "Export Script")

        dom.mygo_call(
            automation,
            "Projects.UpdateNodePositions",
            project_id,
            [
                {"id": img_a, "x": 140, "y": 140, "z_index": 20},
                {"id": img_dup, "x": 420, "y": 140, "z_index": 21},
                {"id": txt_node, "x": 140, "y": 340, "z_index": 22},
            ],
        )
        dom.click(automation, "[data-testid=zoom-fit]")
        dom.wait_viewport_stable(automation, f"{scope} batch export fit")

        # 校验左侧工具栏导出按钮 aria-label 与 tooltip
        toolbar_aria = automation.eval(
            "return document.querySelector('[data-testid=toolbar-export]')?.getAttribute('aria-label')??'';"
        )
        _assert_localized_value(toolbar_aria, expected, "batch_export_toolbar", f"{scope} toolbar export aria")
        toolbar_tip = dom.read_tooltip(automation, "[data-testid=toolbar-export]", f"{scope} toolbar export tooltip")
        _assert_localized_value(toolbar_tip, expected, "batch_export_toolbar", f"{scope} toolbar export tooltip")

        # 框选共享 Blob 的两节点，打开多选右键菜单验证「导出选中成果…」
        bounds = automation.eval(
            f"const rects={json.dumps([img_a, img_dup])}.map(id=>document.querySelector('[data-id=\"'+id+'\"]').getBoundingClientRect());"
            "return {left:Math.min(...rects.map(r=>r.left))-16,top:Math.min(...rects.map(r=>r.top))-16,"
            "right:Math.max(...rects.map(r=>r.right))+16,bottom:Math.max(...rects.map(r=>r.bottom))+16};"
        )
        automation.eval(
            "const p=document.querySelector('.react-flow__pane');p.setPointerCapture=()=>{};p.releasePointerCapture=()=>{};"
            "const b={bubbles:true,cancelable:true,view:window,button:0,pointerId:1,pointerType:'mouse',isPrimary:true};"
            f"p.dispatchEvent(new PointerEvent('pointerdown',{{...b,buttons:1,clientX:{bounds['left']},clientY:{bounds['top']}}}));"
            f"p.dispatchEvent(new PointerEvent('pointermove',{{...b,buttons:1,clientX:{(bounds['left'] + bounds['right']) / 2},clientY:{(bounds['top'] + bounds['bottom']) / 2}}}));"
            "await new Promise(res=>requestAnimationFrame(res));"
            f"p.dispatchEvent(new PointerEvent('pointermove',{{...b,buttons:1,clientX:{bounds['right']},clientY:{bounds['bottom']}}}));"
            "await new Promise(res=>requestAnimationFrame(res));"
            f"p.dispatchEvent(new PointerEvent('pointerup',{{...b,buttons:0,clientX:{bounds['right']},clientY:{bounds['bottom']}}}));"
            f"p.dispatchEvent(new MouseEvent('click',{{...b,clientX:{bounds['right']},clientY:{bounds['bottom']}}}));return true;"
        )
        wait_for(
            automation,
            f"return document.querySelector('[data-id=\"{img_a}\"]')?.classList.contains('selected')"
            f" && document.querySelector('[data-id=\"{img_dup}\"]')?.classList.contains('selected');",
            f"{scope} batch export pair selected",
        )
        dom.context_menu(automation, f'[data-id="{img_a}"]')
        dom.wait_selector(automation, "[data-testid=selection-context-menu]", f"{scope} selection menu", visible=True)
        dom.wait_dialog_settled(automation, "[data-testid=selection-context-menu]", f"{scope} selection menu settled")
        _assert_localized_value(
            dom.text_of(automation, "[data-testid=selection-context-export]"),
            expected,
            "batch_export_selection_item",
            f"{scope} selection context export item",
        )
        if tag != "zh-Hans":
            assert_no_cjk(automation, f"{scope} selection context menu")
        assert_layout_clean(automation, f"{scope} selection context menu")

        # 选单态：画布节点视图（含重复标注）
        dom.click(automation, "[data-testid=selection-context-export]")
        dom.wait_selector(automation, "[data-testid=batch-export-dialog]", f"{scope} batch export dialog", visible=True)
        wait_for(
            automation,
            f"return !!document.querySelector('[data-testid=\"batch-export-dup-{img_dup}\"]');",
            f"{scope} batch export duplicate badge",
        )
        dom.wait_dialog_settled(automation, "[data-testid=batch-export-dialog]", f"{scope} batch export dialog settled")

        for selector, key, desc in (
            ("[data-testid=batch-export-source-canvas]", "batch_export_source_canvas", "source canvas tab"),
            ("[data-testid=batch-export-source-assets]", "batch_export_source_assets", "source assets tab"),
            ("[data-testid=batch-export-kind-all]", "batch_export_filter_all", "filter all"),
            ("[data-testid=batch-export-kind-video]", "batch_export_filter_video", "filter video"),
            ("[data-testid=batch-export-kind-image]", "batch_export_filter_image", "filter image"),
            ("[data-testid=batch-export-kind-audio]", "batch_export_filter_audio", "filter audio"),
            ("[data-testid=batch-export-kind-text]", "batch_export_filter_text", "filter text"),
            ("[data-testid=batch-export-generated-only]", "batch_export_generated_only", "generated only chip"),
            (f'[data-testid="batch-export-dup-{img_dup}"]', "batch_export_duplicate_hint", "duplicate badge"),
            ("[data-testid=batch-export-submit]", "batch_export_submit_1", "submit button"),
        ):
            _assert_localized_value(dom.text_of(automation, selector), expected, key, f"{scope} {desc}")
        if not expected.get("pseudo"):
            summary = dom.text_of(automation, "[data-testid=batch-export-summary]")
            assert expected["batch_export_summary_planned_1"] in summary, (scope, summary)
            assert expected["batch_export_summary_deduped_1"] in summary, (scope, summary)
        if tag != "zh-Hans":
            assert_no_cjk(automation, f"{scope} batch export select canvas")
        assert_batch_export_layout_clean(automation, f"{scope} batch export select canvas")

        # 验证切换类型筛选与「仅已生成」时弹窗顶边、高度与筛选栏不上下跳动
        measure_js = (
            "const d=document.querySelector('[data-testid=batch-export-dialog]').getBoundingClientRect();"
            "const f=document.querySelector('[data-testid=batch-export-kind-all]').getBoundingClientRect();"
            "return {top:d.top,height:d.height,filterTop:f.top};"
        )
        base_metrics = automation.eval(measure_js)
        dom.click(automation, "[data-testid=batch-export-kind-video]")
        wait_for(
            automation,
            "return document.querySelector('[data-testid=batch-export-kind-video]')?.getAttribute('aria-pressed')==='true';",
            f"{scope} filter video active",
        )
        video_metrics = automation.eval(measure_js)
        dom.click(automation, "[data-testid=batch-export-kind-all]")
        dom.click(automation, "[data-testid=batch-export-generated-only]")
        wait_for(
            automation,
            "return document.querySelector('[data-testid=batch-export-generated-only]')?.getAttribute('aria-pressed')==='true';",
            f"{scope} generated only active",
        )
        gen_metrics = automation.eval(measure_js)
        dom.click(automation, "[data-testid=batch-export-generated-only]")
        wait_for(
            automation,
            "return document.querySelector('[data-testid=batch-export-generated-only]')?.getAttribute('aria-pressed')==='false';",
            f"{scope} generated only restored",
        )
        for check_label, metrics in (("kind-video", video_metrics), ("generated-only", gen_metrics)):
            assert abs(metrics["top"] - base_metrics["top"]) <= 1, (scope, check_label, base_metrics, metrics)
            assert abs(metrics["height"] - base_metrics["height"]) <= 1, (scope, check_label, base_metrics, metrics)
            assert abs(metrics["filterTop"] - base_metrics["filterTop"]) <= 1, (scope, check_label, base_metrics, metrics)

        # 双来源切换：本项目素材视图
        dom.click(automation, "[data-testid=batch-export-source-assets]")
        wait_for(
            automation,
            "return document.querySelector('[data-testid=batch-export-source-assets]')?.getAttribute('aria-selected')==='true'"
            f" && !!document.querySelector('[data-testid=\"batch-export-check-{asset_a}\"]');",
            f"{scope} batch export assets tab",
        )
        assert not dom.exists(automation, "[data-testid=batch-export-kind-text]")
        if tag != "zh-Hans":
            assert_no_cjk(automation, f"{scope} batch export select assets")
        assert_batch_export_layout_clean(automation, f"{scope} batch export select assets")

        # 切回画布节点执行真实导出并验证结果态（含重复跳过）
        dom.click(automation, "[data-testid=batch-export-source-canvas]")
        wait_for(
            automation,
            "return document.querySelector('[data-testid=batch-export-source-canvas]')?.getAttribute('aria-selected')==='true';",
            f"{scope} batch export back to canvas tab",
        )
        out_dir = temp_path / f"i18n-out-{slug}"
        out_dir.mkdir(parents=True, exist_ok=True)
        dom.install_native_responses(automation, {"MediaFiles.ChooseExportDirectory": str(out_dir)})
        dom.click(automation, "[data-testid=batch-export-submit]")
        dom.wait_selector(automation, "[data-testid=batch-export-result]", f"{scope} batch export result", visible=True)
        dom.wait_dialog_settled(automation, "[data-testid=batch-export-dialog]", f"{scope} batch export result settled")
        _assert_localized_value(
            dom.text_of(automation, "[data-testid=batch-export-open-folder]"),
            expected,
            "batch_export_open_folder",
            f"{scope} open folder button",
        )
        _assert_localized_value(
            dom.text_of(automation, "[data-testid=batch-export-back]"),
            expected,
            "batch_export_back",
            f"{scope} success back to list button",
        )
        _assert_localized_value(
            dom.text_of(automation, "[data-testid=batch-export-done]"),
            expected,
            "batch_export_done",
            f"{scope} done button",
        )
        if not expected.get("pseudo"):
            res_text = dom.text_of(automation, "[data-testid=batch-export-result]")
            assert expected["batch_export_result_exported_1"] in res_text, (scope, res_text)
            assert expected["batch_export_result_deduped_1"] in res_text, (scope, res_text)
            assert expected["batch_export_result_dir_label"] in res_text, (scope, res_text)
            assert expected["batch_export_result_files_label"] in res_text, (scope, res_text)
        if tag != "zh-Hans":
            assert_no_cjk(automation, f"{scope} batch export result")
        assert_batch_export_layout_clean(automation, f"{scope} batch export result")
        dom.click(automation, "[data-testid=batch-export-done]")
        dom.wait_selector(automation, "[data-testid=batch-export-dialog]", f"{scope} result closed", absent=True)

        # 目录级错误结果态（验证返回清单与更换目录重试按钮文案及布局）
        media_root = temp_path / "config" / "Kurobako" / "media"
        dom.click(automation, "[data-testid=toolbar-export]")
        dom.wait_selector(automation, "[data-testid=batch-export-dialog]", f"{scope} error dialog", visible=True)
        wait_for(
            automation,
            f"return !!document.querySelector('[data-testid=\"batch-export-check-{img_a}\"]');",
            f"{scope} error dialog loaded",
        )
        dom.install_native_responses(automation, {"MediaFiles.ChooseExportDirectory": str(media_root)})
        dom.click(automation, "[data-testid=batch-export-submit]")
        dom.wait_selector(automation, "[data-testid=batch-export-result]", f"{scope} dir error result", visible=True)
        dom.wait_dialog_settled(automation, "[data-testid=batch-export-dialog]", f"{scope} dir error result settled")
        _assert_localized_value(
            dom.text_of(automation, "[data-testid=batch-export-back]"),
            expected,
            "batch_export_back",
            f"{scope} back to list button",
        )
        _assert_localized_value(
            dom.text_of(automation, "[data-testid=batch-export-retry-new-dir]"),
            expected,
            "batch_export_retry_new_dir",
            f"{scope} retry new directory button",
        )
        if not expected.get("pseudo"):
            err_text = dom.text_of(automation, "[data-testid=batch-export-result]")
            assert expected["batch_export_err_target_invalid"] in err_text, (scope, err_text)
        if tag != "zh-Hans":
            assert_no_cjk(automation, f"{scope} batch export dir error result")
        assert_batch_export_layout_clean(automation, f"{scope} batch export dir error result")
        dom.click(automation, "[data-testid=batch-export-done]")
        dom.wait_selector(automation, "[data-testid=batch-export-dialog]", f"{scope} error dialog closed", absent=True)
        dom.flush_pending(automation)
    finally:
        if return_to_project_id and return_to_project_id != project_id:
            dom.back_to_projects(automation)
            dom.open_project(automation, return_to_project_id)
            dom.wait_for_saved(automation)


def assert_image_editor_layout_clean(
    automation: Automation, label: str, *, expect_crop_controls: bool = True
) -> None:
    violations = automation.eval(
        f"const expectCrop = {'true' if expect_crop_controls else 'false'};"
        + r"""
        const dialog = document.querySelector(".image-editor-dialog");
        if (!dialog) return [{kind: "dialog-missing"}];
        const violations = [];
        if (document.documentElement.scrollWidth > innerWidth + 1 || document.body.scrollWidth > innerWidth + 1) {
          violations.push({kind: "document-horizontal-overflow", doc: document.documentElement.scrollWidth, body: document.body.scrollWidth, vw: innerWidth});
        }
        const dr = dialog.getBoundingClientRect();
        if (dr.left < -0.5 || dr.right > innerWidth + 0.5 || dr.top < -0.5 || dr.bottom > innerHeight + 0.5) {
          violations.push({kind: "dialog-out-of-viewport", rect: {l: dr.left, r: dr.right, t: dr.top, b: dr.bottom}, vw: innerWidth, vh: innerHeight});
        }
        if (dialog.scrollWidth > dialog.clientWidth + 1) {
          violations.push({kind: "dialog-horizontal-overflow", sw: dialog.scrollWidth, cw: dialog.clientWidth});
        }
        const header = dialog.querySelector(".image-editor-header");
        const topToolbar = dialog.querySelector(".image-editor-top-toolbar");
        const footer = dialog.querySelector(".image-editor-footer");
        const toolbar = dialog.querySelector(".image-editor-toolbar");
        if (header && header.scrollWidth > header.clientWidth + 1) {
          violations.push({kind: "header-horizontal-overflow", sw: header.scrollWidth, cw: header.clientWidth});
        }
        if (topToolbar && topToolbar.scrollWidth > topToolbar.clientWidth + 1) {
          violations.push({kind: "top-toolbar-horizontal-overflow", sw: topToolbar.scrollWidth, cw: topToolbar.clientWidth});
        }
        if (footer && footer.scrollWidth > footer.clientWidth + 1) {
          violations.push({kind: "footer-horizontal-overflow", sw: footer.scrollWidth, cw: footer.clientWidth});
        }
        const footerActions = footer?.querySelector(":scope > .image-editor-actions") ?? footer?.querySelector(":scope > div:last-child");
        if (toolbar && footerActions && toolbar !== footerActions && getComputedStyle(toolbar).display !== "contents") {
          const tr = toolbar.getBoundingClientRect();
          const fr = footerActions.getBoundingClientRect();
          const sameRow = tr.top < fr.bottom - 0.5 && tr.bottom > fr.top + 0.5;
          if (sameRow && tr.right > fr.left + 0.5) {
            violations.push({kind: "toolbar-actions-overlap", toolbarRight: tr.right, actionsLeft: fr.left});
          }
        }
        const checkButtonContainer = (container, prefix) => {
          if (!container) return [];
          const cr = container.getBoundingClientRect();
          const buttons = [...container.querySelectorAll("button")].filter((el) => {
            if (!el.getClientRects().length) return false;
            const style = getComputedStyle(el);
            return style.display !== "none" && style.visibility !== "hidden";
          });
          for (let i = 0; i < buttons.length; i += 1) {
            const btn = buttons[i];
            const br = btn.getBoundingClientRect();
            if (br.width <= 0 || br.height <= 0) {
              violations.push({kind: `${prefix}-button-collapsed`, text: btn.innerText.trim(), aria: btn.getAttribute("aria-label") || ""});
              continue;
            }
            if (
              br.left < cr.left - 0.5 || br.right > cr.right + 0.5 ||
              br.top < cr.top - 0.5 || br.bottom > cr.bottom + 0.5 ||
              br.left < dr.left - 0.5 || br.right > dr.right + 0.5 ||
              btn.scrollWidth > btn.clientWidth + 1
            ) {
              violations.push({
                kind: `${prefix}-button-clipped`,
                text: btn.innerText.trim(),
                aria: btn.getAttribute("aria-label") || "",
                btn: {l: br.left, r: br.right, t: br.top, b: br.bottom},
                container: {l: cr.left, r: cr.right, t: cr.top, b: cr.bottom},
                sw: btn.scrollWidth,
                cw: btn.clientWidth,
              });
            }
            for (let j = i + 1; j < buttons.length; j += 1) {
              const other = buttons[j];
              const or = other.getBoundingClientRect();
              const overlaps = br.left < or.right - 0.5 && br.right > or.left + 0.5 && br.top < or.bottom - 0.5 && br.bottom > or.top + 0.5;
              if (overlaps) {
                violations.push({kind: `${prefix}-button-overlap`, a: btn.innerText.trim(), b: other.innerText.trim()});
              }
            }
          }
          return buttons;
        };
        checkButtonContainer(topToolbar, "top-toolbar");
        const footerButtons = checkButtonContainer(footer, "footer");
        if (footer && expectCrop) {
          const actualBtn = footerButtons.find((b) => b.innerText.trim().includes("100%"));
          const resetBtn = footer.querySelector("[data-testid=image-crop-reset]");
          if (!actualBtn) violations.push({kind: "footer-actual-size-missing"});
          if (!resetBtn || !footerButtons.includes(resetBtn)) violations.push({kind: "footer-reset-missing"});
        }
        if (header) {
          const hr = header.getBoundingClientRect();
          for (const btn of header.querySelectorAll("button")) {
            const br = btn.getBoundingClientRect();
            if (br.left < hr.left - 0.5 || br.right > hr.right + 0.5) {
              violations.push({kind: "header-button-clipped", aria: btn.getAttribute("aria-label") || ""});
            }
          }
        }
        return violations.slice(0, 30);
        """
    )
    if violations:
        raise AssertionError(f"image editor layout overflow on {label}: {violations}")
    assert_physical_dom_health(automation, label)


def verify_image_crop_i18n(
    automation: Automation,
    tag: str,
    expected: dict[str, Any],
    temp_path: Path,
    *,
    label_suffix: str = "",
) -> None:
    scope = f"{tag}{label_suffix}"
    slug = scope.lower().replace(" ", "-")
    if dom.exists(automation, "[data-testid=node-configuration-dock]"):
        dom.close_config(automation)
    if dom.exists(automation, "[data-testid=media-viewer]"):
        dom.close_viewer(automation)

    src_path = write_png(temp_path / f"i18n-crop-{slug}.png", 240, 160, (70, 120, 180))
    project_id = str(
        automation.eval("return document.querySelector('[data-testid=workspace]')?.dataset.projectId ?? '';")
    )
    src_node = dom.add_node_at(automation, "image", 180, 180)
    crop_node: str | None = None
    try:
        dom.import_node_media(automation, src_node, src_path)
        wait_for(
            automation,
            f"const img=document.querySelector('[data-id=\"{src_node}\"] img');"
            "return Boolean(img&&img.complete&&img.naturalWidth===240);",
            f"{scope} crop source image ready",
        )
        dom.click(automation, "[data-testid=zoom-fit]")
        dom.wait_viewport_stable(automation, f"{scope} crop fixture fit")

        dom.open_node_action_edit_menu(automation, src_node)
        _assert_localized_value(
            dom.text_of(automation, "[data-testid=node-action-bar-crop]"),
            expected,
            "canvas_menu_crop",
            f"{scope} node action bar crop item",
        )
        if tag != "zh-Hans":
            assert_no_cjk(automation, f"{scope} crop action bar menu")
        dom.click(automation, "[data-testid=node-action-bar-crop]")
        dom.wait_selector(automation, "[data-testid=image-editor-stage]", f"{scope} crop editor", visible=True)
        wait_for(
            automation,
            "const img=document.querySelector('[data-testid=image-editor-stage] img');"
            "return Boolean(img&&img.complete&&img.naturalWidth===240);",
            f"{scope} crop editor image loaded",
        )
        _assert_localized_value(
            dom.text_of(automation, ".image-editor-header h2, .image-editor-header [id]"),
            expected,
            "image_editor_crop_title",
            f"{scope} editor title",
        )
        _assert_localized_value(
            dom.text_of(automation, "[data-testid=image-crop-aspect-select]"),
            expected,
            "image_editor_aspect_free",
            f"{scope} free preset",
        )
        action_texts = automation.eval(
            "return [...document.querySelectorAll('.image-editor-footer > div:last-child button')].map(b=>b.textContent.trim());"
        )
        _assert_localized_value(action_texts[0], expected, "image_editor_cancel", f"{scope} cancel button")
        _assert_localized_value(action_texts[1], expected, "image_editor_crop_confirm", f"{scope} confirm button")
        if tag != "zh-Hans":
            assert_no_cjk(automation, f"{scope} image crop editor")
        assert_image_editor_layout_clean(automation, f"{scope} image crop editor")

        automation.eval(
            "const btns=[...document.querySelectorAll('.image-editor-footer > div:last-child button')];"
            "btns[1].click();return true;"
        )
        dom.wait_selector(automation, "[data-testid=image-editor-stage]", f"{scope} crop editor closed", absent=True)
        wait_for(
            automation,
            "return Boolean(document.querySelector('[data-testid=canvas-notice]'));",
            f"{scope} crop created notice",
        )
        notice_text = dom.text_of(automation, "[data-testid=canvas-notice]")
        if expected.get("pseudo"):
            assert notice_text.startswith("[") and notice_text.endswith("]"), notice_text
        else:
            assert expected["crop_created_prefix"] in notice_text, (scope, notice_text)
        crop_node = str(
            wait_for(
                automation,
                f"const el=[...document.querySelectorAll('.react-flow__node.selected')][0];"
                f"return el&&el.dataset.id!=={json.dumps(src_node)}?el.dataset.id:null;",
                f"{scope} cropped node selected",
            )
        )
        # 裁剪保持镜头静止，窄视口下先 zoom-fit 再扫描浮置节点名称，避免把正常视口外新节点误报为溢出
        dom.click(automation, "[data-testid=zoom-fit]")
        wait_for(
            automation,
            "const labels=[...document.querySelectorAll('[data-testid^=node-name-label-floating-]')];"
            "return labels.every(el=>{const r=el.getBoundingClientRect();"
            "return r.left>=-0.5&&r.top>=-0.5&&r.right<=innerWidth+0.5&&r.bottom<=innerHeight+0.5;});",
            f"{scope} crop nodes fitted",
        )
        if tag != "zh-Hans":
            assert_no_cjk(automation, f"{scope} crop created notice")
        assert_layout_clean(automation, f"{scope} crop created notice")
        dom.context_menu(automation, f'[data-id="{crop_node}"] .node-main-card')
        dom.wait_selector(automation, "[data-testid=node-context-menu]", f"{scope} cropped node menu", visible=True)
        assert not dom.exists(automation, "[data-testid=node-context-save-prompt]")
        _assert_localized_value(
            dom.text_of(automation, "[data-testid=node-context-metadata]"),
            expected,
            "viewer_source_info_label",
            f"{scope} crop node source info item",
        )
        dom.click(automation, "[data-testid=node-context-metadata]")
        dom.wait_selector(automation, "[data-testid=viewer-metadata-panel]", f"{scope} source info drawer", visible=True)
        dom.wait_selector(
            automation, "[data-testid=viewer-derivation-operation]", f"{scope} derivation op ready", visible=True
        )
        _assert_localized_value(
            dom.text_of(automation, "[data-testid=viewer-metadata-panel] header span"),
            expected,
            "viewer_source_info_label",
            f"{scope} source info drawer heading",
        )
        op_val = dom.text_of(automation, "[data-testid=viewer-derivation-operation] strong")
        _assert_localized_value(op_val, expected, "viewer_derivation_op_crop", f"{scope} derivation op")
        if tag != "zh-Hans":
            assert_no_cjk(automation, f"{scope} viewer source info drawer")
        assert_layout_clean(automation, f"{scope} viewer source info drawer")
        assert_physical_dom_health(automation, f"{scope} viewer source info drawer")
        if not label_suffix:
            overlap = automation.eval(
                "const t=document.querySelector('[data-testid=viewer-metadata-panel] header span').getBoundingClientRect();"
                "const c=document.querySelector('.viewer-stage-chrome').getBoundingClientRect();"
                "return Math.min(t.right,c.right)-Math.max(t.left,c.left);"
            )
            assert float(overlap) <= 0.5, (scope, overlap)
        dom.close_viewer(automation)
        dom.flush_pending(automation)
    finally:
        if dom.exists(automation, "[data-testid=media-viewer]"):
            dom.close_viewer(automation)
        if project_id:
            cleanup_ids = [nid for nid in (src_node, crop_node) if nid]
            dom.mygo_call(automation, "Projects.DeleteCanvasNodes", project_id, cleanup_ids)
            dom.flush_pending(automation)
            wait_for(
                automation,
                f"return {json.dumps(cleanup_ids)}.every(id=>!document.querySelector('[data-id=\"'+id+'\"]'));",
                f"{scope} crop fixture nodes removed",
            )


def verify_image_inpaint_i18n(
    automation: Automation,
    tag: str,
    expected: dict[str, Any],
    temp_path: Path,
    *,
    label_suffix: str = "",
) -> None:
    scope = f"{tag}{label_suffix}"
    slug = scope.lower().replace(" ", "-")
    if dom.exists(automation, "[data-testid=node-configuration-dock]"):
        dom.close_config(automation)
    if dom.exists(automation, "[data-testid=media-viewer]"):
        dom.close_viewer(automation)

    src_path = write_png(temp_path / f"i18n-inpaint-{slug}.png", 240, 160, (60, 190, 95))
    project_id = str(
        automation.eval("return document.querySelector('[data-testid=workspace]')?.dataset.projectId ?? '';")
    )
    src_node = dom.add_node_at(automation, "image", 180, 180)
    inpaint_node: str | None = None
    try:
        dom.import_node_media(automation, src_node, src_path)
        wait_for(
            automation,
            f"const img=document.querySelector('[data-id=\"{src_node}\"] img');"
            "return Boolean(img&&img.complete&&img.naturalWidth===240);",
            f"{scope} inpaint source image ready",
        )
        dom.click(automation, "[data-testid=zoom-fit]")
        dom.wait_viewport_stable(automation, f"{scope} inpaint fixture fit")

        dom.open_node_action_edit_menu(automation, src_node)
        _assert_localized_value(
            dom.text_of(automation, "[data-testid=node-action-bar-inpaint]"),
            expected,
            "canvas_menu_inpaint",
            f"{scope} node action bar inpaint item",
        )
        if tag != "zh-Hans":
            assert_no_cjk(automation, f"{scope} inpaint action bar menu")
        dom.click(automation, "[data-testid=node-action-bar-inpaint]")
        dom.wait_selector(automation, "[data-testid=image-inpaint-overlay]", f"{scope} inpaint editor", visible=True)
        wait_for(
            automation,
            "const img=document.querySelector('[data-testid=image-editor-stage] img');"
            "return Boolean(img&&img.complete&&img.naturalWidth===240)"
            "&&Boolean(document.querySelector('[data-testid=image-inpaint-model-select]'));",
            f"{scope} inpaint editor image and model ready",
        )
        _assert_localized_value(
            dom.text_of(automation, ".image-editor-header h2, .image-editor-header [id]"),
            expected,
            "image_editor_inpaint_title",
            f"{scope} inpaint editor title",
        )
        tool_labels = automation.eval(
            "return ["
            "document.querySelector('[data-testid=image-inpaint-tool-brush]')?.getAttribute('aria-label')??'',"
            "document.querySelector('[data-testid=image-inpaint-tool-eraser]')?.getAttribute('aria-label')??''"
            "];"
        )
        _assert_localized_value(tool_labels[0], expected, "image_editor_inpaint_brush", f"{scope} brush button")
        _assert_localized_value(tool_labels[1], expected, "image_editor_inpaint_eraser", f"{scope} eraser button")
        clear_label = automation.eval(
            "return document.querySelector('[data-testid=image-inpaint-clear]')?.getAttribute('aria-label')??'';"
        )
        _assert_localized_value(clear_label, expected, "image_editor_inpaint_clear", f"{scope} clear button")
        prompt_placeholder = automation.eval(
            "return document.querySelector('.image-inpaint-prompt')?.getAttribute('placeholder')??'';"
        )
        _assert_localized_value(
            prompt_placeholder, expected, "image_editor_inpaint_prompt_placeholder", f"{scope} prompt placeholder"
        )
        action_texts = automation.eval(
            "return [...document.querySelectorAll('.image-editor-footer > div:last-child button')].map(b=>b.textContent.trim());"
        )
        _assert_localized_value(action_texts[0], expected, "image_editor_cancel", f"{scope} inpaint cancel button")
        _assert_localized_value(action_texts[1], expected, "image_editor_inpaint_confirm", f"{scope} inpaint confirm button")
        if tag != "zh-Hans":
            assert_no_cjk(automation, f"{scope} image inpaint editor")
        assert_image_editor_layout_clean(
            automation, f"{scope} image inpaint editor", expect_crop_controls=False
        )

        # 绘制一笔合成指针并提交，核验创建轻提示与来源信息抽屉全部新增文案
        automation.eval(
            "const o=document.querySelector('[data-testid=image-inpaint-overlay]');"
            "const m=document.querySelector('.image-inpaint-mask-canvas').getBoundingClientRect();"
            "o.setPointerCapture=()=>{};o.releasePointerCapture=()=>{};"
            "const cx=m.left+m.width*0.5,cy=m.top+m.height*0.5;"
            "const b={bubbles:true,cancelable:true,view:window,button:0,pointerId:1,pointerType:'mouse',isPrimary:true};"
            "o.dispatchEvent(new PointerEvent('pointerdown',{...b,buttons:1,clientX:cx-16,clientY:cy}));"
            "o.dispatchEvent(new PointerEvent('pointermove',{...b,buttons:1,clientX:cx+16,clientY:cy}));"
            "o.dispatchEvent(new PointerEvent('pointerup',{...b,buttons:0,clientX:cx+16,clientY:cy}));"
            "return true;"
        )
        dom.set_input(automation, "", "Make center bright", selector=".image-inpaint-prompt")
        wait_for(
            automation,
            "const btns=[...document.querySelectorAll('.image-editor-footer > div:last-child button')];"
            "return Boolean(btns[1]&&!btns[1].disabled);",
            f"{scope} inpaint confirm enabled",
        )
        automation.eval(
            "const btns=[...document.querySelectorAll('.image-editor-footer > div:last-child button')];"
            "btns[1].click();return true;"
        )
        dom.wait_selector(automation, "[data-testid=image-editor-stage]", f"{scope} inpaint editor closed", absent=True)
        wait_for(
            automation,
            "return Boolean(document.querySelector('[data-testid=canvas-notice]'));",
            f"{scope} inpaint created notice",
        )
        notice_text = dom.text_of(automation, "[data-testid=canvas-notice]")
        if expected.get("pseudo"):
            assert notice_text.startswith("[") and notice_text.endswith("]"), notice_text
        else:
            assert expected["inpaint_created_prefix"] in notice_text, (scope, notice_text)
        inpaint_node = str(
            wait_for(
                automation,
                f"const el=[...document.querySelectorAll('.react-flow__node.selected')][0];"
                f"return el&&el.dataset.id!=={json.dumps(src_node)}?el.dataset.id:null;",
                f"{scope} inpainted node selected",
            )
        )
        dom.click(automation, "[data-testid=zoom-fit]")
        wait_for(
            automation,
            "const labels=[...document.querySelectorAll('[data-testid^=node-name-label-floating-]')];"
            "return labels.every(el=>{const r=el.getBoundingClientRect();"
            "return r.left>=-0.5&&r.top>=-0.5&&r.right<=innerWidth+0.5&&r.bottom<=innerHeight+0.5;});",
            f"{scope} inpaint nodes fitted",
        )
        if tag != "zh-Hans":
            assert_no_cjk(automation, f"{scope} inpaint created notice")
        assert_layout_clean(automation, f"{scope} inpaint created notice")

        wait_for(
            automation,
            f"const tasks=(await window.mygo.call('Generation.GetProjectTasksSnapshot',{json.dumps(project_id)},50)).list_tasks;"
            f"const t=tasks.find(x=>x.node_id==={json.dumps(inpaint_node)});"
            "return t&&t.status==='succeeded'?t:null;",
            f"{scope} inpaint generation task succeeded",
            timeout=45.0,
        )
        wait_for(
            automation,
            f"const n=await window.mygo.call('Nodes.GetNode',{json.dumps(inpaint_node)});"
            "return n.current_asset_id&&n.version_count===1&&n.media?.has_metadata===true?n:null;",
            f"{scope} inpaint node metadata ready",
        )

        dom.context_menu(automation, f'[data-id="{inpaint_node}"] .node-main-card')
        dom.wait_selector(automation, "[data-testid=node-context-menu]", f"{scope} inpainted node menu", visible=True)
        assert dom.exists(automation, "[data-testid=node-context-save-prompt]")
        dom.click(automation, "[data-testid=node-context-metadata]")
        dom.wait_selector(automation, "[data-testid=viewer-metadata-panel]", f"{scope} inpaint metadata drawer", visible=True)
        dom.wait_selector(
            automation, "[data-testid=viewer-metadata-model]", f"{scope} inpaint metadata model ready", visible=True
        )
        dom.wait_selector(
            automation, "[data-testid=viewer-metadata-prompt]", f"{scope} inpaint metadata prompt ready", visible=True
        )
        drawer_aria = automation.eval(
            "return document.querySelector('[data-testid=viewer-metadata-panel]')?.getAttribute('aria-label')??'';"
        )
        _assert_localized_value(drawer_aria, expected, "viewer_metadata_label", f"{scope} inpaint metadata drawer aria")
        assert not dom.exists(automation, "[data-testid=viewer-derivation-operation]")
        if tag != "zh-Hans":
            assert_no_cjk(automation, f"{scope} inpaint metadata drawer")
        assert_layout_clean(automation, f"{scope} inpaint metadata drawer")
        assert_physical_dom_health(automation, f"{scope} inpaint metadata drawer")
        if not label_suffix:
            overlap = automation.eval(
                "const t=document.querySelector('[data-testid=viewer-metadata-panel] header span').getBoundingClientRect();"
                "const c=document.querySelector('.viewer-stage-chrome').getBoundingClientRect();"
                "return Math.min(t.right,c.right)-Math.max(t.left,c.left);"
            )
            assert float(overlap) <= 0.5, (scope, overlap)
        dom.close_viewer(automation)
        dom.flush_pending(automation)
    finally:
        if dom.exists(automation, "[data-testid=media-viewer]"):
            dom.close_viewer(automation)
        if project_id:
            cleanup_ids = [nid for nid in (src_node, inpaint_node) if nid]
            dom.mygo_call(automation, "Projects.DeleteCanvasNodes", project_id, cleanup_ids)
            dom.flush_pending(automation)
            wait_for(
                automation,
                f"return {json.dumps(cleanup_ids)}.every(id=>!document.querySelector('[data-id=\"'+id+'\"]'));",
                f"{scope} inpaint fixture nodes removed",
            )


def _close_localized_viewer(automation: Automation, scope: str) -> None:
    if dom.exists(automation, "[data-testid=media-viewer]"):
        dom.click(automation, "[data-testid=media-viewer] .viewer-stage-chrome button:last-child")
        dom.wait_selector(automation, "[data-testid=media-viewer]", f"{scope} viewer closed", absent=True)


def _assert_viewer_drawer_no_overlap(automation: Automation, scope: str) -> None:
    snap = automation.eval(
        "const panel=document.querySelector('[data-testid=viewer-metadata-panel]');"
        "const title=panel.querySelector('header span');"
        "const tr=title.getBoundingClientRect();"
        "const tools=document.querySelector('[data-testid=viewer-stage-tools]').getBoundingClientRect();"
        "const chrome=document.querySelector('.viewer-stage-chrome').getBoundingClientRect();"
        "const orbs=[...document.querySelectorAll('[data-testid=viewer-stage-tools] button, .viewer-stage-chrome button')]"
        ".filter(b=>b.getClientRects().length>0).map(b=>{"
        "const r=b.getBoundingClientRect();"
        "return {label:b.getAttribute('aria-label')||'',left:r.left,right:r.right,top:r.top,bottom:r.bottom,width:r.width,height:r.height};});"
        "return {titleScroll:title.scrollWidth,titleClient:title.clientWidth,"
        "titleRect:{left:tr.left,right:tr.right,top:tr.top,bottom:tr.bottom},"
        "toolsRect:{left:tools.left,right:tools.right,top:tools.top,bottom:tools.bottom},"
        "chromeRect:{left:chrome.left,right:chrome.right,top:chrome.top,bottom:chrome.bottom},"
        "orbs,vw:innerWidth,vh:innerHeight};"
    )
    assert snap["titleScroll"] <= snap["titleClient"] + 1, (scope, snap)
    for pair_name, a, b in (
        ("tools-vs-title", snap["toolsRect"], snap["titleRect"]),
        ("chrome-vs-title", snap["chromeRect"], snap["titleRect"]),
        ("tools-vs-chrome", snap["toolsRect"], snap["chromeRect"]),
    ):
        overlap = not (
            a["right"] <= b["left"] + 0.5
            or b["right"] <= a["left"] + 0.5
            or a["bottom"] <= b["top"] + 0.5
            or b["bottom"] <= a["top"] + 0.5
        )
        assert not overlap, f"{scope} {pair_name} overlap: {snap}"
    orbs = snap["orbs"]
    for idx, orb in enumerate(orbs):
        assert orb["width"] > 0 and orb["height"] > 0, (scope, orb)
        assert orb["left"] >= -0.5 and orb["right"] <= snap["vw"] + 0.5, (scope, orb, snap["vw"])
        assert orb["top"] >= -0.5 and orb["bottom"] <= snap["vh"] + 0.5, (scope, orb, snap["vh"])
        for other in orbs[idx + 1 :]:
            overlap = not (
                orb["right"] <= other["left"] + 0.5
                or other["right"] <= orb["left"] + 0.5
                or orb["bottom"] <= other["top"] + 0.5
                or other["bottom"] <= orb["top"] + 0.5
            )
            assert not overlap, f"{scope} orb overlap: {orb} vs {other}"


def verify_video_extract_frame_i18n(
    automation: Automation,
    tag: str,
    expected: dict[str, Any],
    provider_id: str,
    *,
    label_suffix: str = "",
) -> None:
    """在当前语言与视口（1280×860 或 860×560）下验收视频右键抽帧子菜单、查看器圆钮菜单/抽屉与来源信息抽屉"""
    scope = f"{tag}{label_suffix}"
    if dom.exists(automation, "[data-testid=node-configuration-dock]"):
        dom.close_config(automation)
    _close_localized_viewer(automation, f"{scope} reset")

    project_id = str(
        automation.eval("return document.querySelector('[data-testid=workspace]')?.dataset.projectId ?? '';")
    )
    video_node = ""
    frame_node: str | None = None
    try:
        video_node = str(
            automation.eval(
                f"""
                const projectID = {json.dumps(project_id)};
                const providerID = {json.dumps(provider_id)};
                const created = await window.mygo.call("Projects.CreateCanvasNode", projectID, "video", 200, 180);
                const cfg = await window.mygo.call("Nodes.UpdateNodeConfig", created.node.id, {{
                  provider_id: providerID,
                  model_id: "MiniMax-H3-Max",
                  input_mode: "text-to-video",
                  prompt: [{{ type: "text", text: "i18n extract frame video" }}],
                }});
                if (!cfg.evaluated || cfg.evaluated.model_status !== "available") {{
                  throw new Error("video model unavailable: " + JSON.stringify(cfg.evaluated));
                }}
                await window.mygo.call("Nodes.SubmitNodeTask", created.node.id);
                return created.node.id;
                """
            )
        )
        wait_for(
            automation,
            f"const n=await window.mygo.call('Nodes.GetNode',{json.dumps(video_node)});"
            "return Boolean(n&&n.current_asset_id&&!n.task_locked);",
            f"{scope} video fixture generated",
            timeout=30.0,
        )
        wait_for(
            automation,
            f"const v=document.querySelector('[data-id=\"{video_node}\"] video');"
            "return Boolean(v&&v.getAttribute('src')&&v.readyState>=1);",
            f"{scope} video fixture ready",
        )
        dom.click(automation, "[data-testid=zoom-fit]")
        dom.wait_viewport_stable(automation, f"{scope} video extract fit")

        # 1. 先核验瘦身后视频节点右键菜单零溢出且不含媒体编辑项
        dom.context_menu(automation, f'[data-id="{video_node}"] .node-main-card')
        dom.wait_selector(automation, "[data-testid=node-context-menu]", f"{scope} slimmed video node menu", visible=True)
        assert not dom.exists(automation, "[data-testid=node-context-extract-frame]")
        assert not dom.exists(automation, "[data-testid=node-context-trim-video]")
        slim_menu = automation.eval(
            "const m=document.querySelector('[data-testid=node-context-menu]');"
            "const d=document.querySelector('[data-testid=node-context-delete]');"
            "const mr=m.getBoundingClientRect(), dr=d.getBoundingClientRect();"
            "return {scrollH:m.scrollHeight,clientH:m.clientHeight,delTop:dr.top,delBottom:dr.bottom,vh:innerHeight};"
        )
        assert slim_menu["scrollH"] <= slim_menu["clientH"] + 2, (scope, slim_menu)
        assert slim_menu["delBottom"] <= slim_menu["vh"] + 1, (scope, slim_menu)
        dom.press_escape(automation, "[data-testid=node-context-menu]")
        dom.wait_selector(automation, "[data-testid=node-context-menu]", f"{scope} slimmed video menu closed", absent=True)

        # 2. 画布视频 Node Action Bar「提取帧」下拉菜单
        dom.open_node_action_bar(automation, video_node)
        _assert_localized_value(
            dom.text_of(automation, "[data-testid=node-action-bar-extract-frame]"),
            expected,
            "canvas_menu_extract_frame",
            f"{scope} action bar extract trigger",
        )
        dom.click(automation, "[data-testid=node-action-bar-extract-frame]")
        dom.wait_selector(automation, "[data-testid=node-action-bar-extract-frame-menu]", f"{scope} extract dropdown popup", visible=True)
        cur_item = automation.eval(
            "const el=document.querySelector('[data-testid=node-action-bar-extract-frame-current]');"
            "return {label:(el?.firstElementChild?.textContent||'').trim(),"
            "time:(document.querySelector('[data-testid=node-action-bar-extract-frame-current-time]')?.textContent||'').trim()};"
        )
        _assert_localized_value(cur_item["label"], expected, "canvas_menu_extract_frame_current", f"{scope} canvas current item")
        assert cur_item["time"] == "00:00.0", (scope, cur_item)
        _assert_localized_value(
            dom.text_of(automation, "[data-testid=node-action-bar-extract-frame-first]"),
            expected,
            "canvas_menu_extract_frame_first",
            f"{scope} canvas first item",
        )
        _assert_localized_value(
            dom.text_of(automation, "[data-testid=node-action-bar-extract-frame-last]"),
            expected,
            "canvas_menu_extract_frame_last",
            f"{scope} canvas last item",
        )
        if tag != "zh-Hans":
            assert_no_cjk(automation, f"{scope} canvas extract frame menu")
        assert_layout_clean(automation, f"{scope} canvas extract frame menu")

        # 3. 点击提取首帧并检查轻提示与抽帧图片「来源信息」抽屉
        dom.click(automation, "[data-testid=node-action-bar-extract-frame-first]")
        dom.wait_selector(automation, "[data-testid=canvas-notice]", f"{scope} extract frame notice", visible=True)
        notice_text = dom.text_of(automation, "[data-testid=canvas-notice]")
        if expected.get("pseudo"):
            assert notice_text.startswith("[") and notice_text.endswith("]"), (scope, notice_text)
        else:
            assert expected["extract_frame_created_prefix"] in notice_text, (scope, notice_text)
        frame_node = str(
            wait_for(
                automation,
                f"const el=[...document.querySelectorAll('.react-flow__node.selected')][0];"
                f"return el&&el.dataset.id!=={json.dumps(video_node)}?el.dataset.id:null;",
                f"{scope} extracted frame selected",
            )
        )
        dom.click(automation, "[data-testid=zoom-fit]")
        wait_for(
            automation,
            "const labels=[...document.querySelectorAll('[data-testid^=node-name-label-floating-]')];"
            "return labels.every(el=>{const r=el.getBoundingClientRect();"
            "return r.left>=-0.5&&r.top>=-0.5&&r.right<=innerWidth+0.5&&r.bottom<=innerHeight+0.5;});",
            f"{scope} video extract nodes fitted",
        )
        if tag != "zh-Hans":
            assert_no_cjk(automation, f"{scope} extract frame created notice")
        assert_layout_clean(automation, f"{scope} extract frame created notice")

        dom.context_menu(automation, f'[data-id="{frame_node}"] .node-main-card')
        dom.wait_selector(automation, "[data-testid=node-context-menu]", f"{scope} frame node menu", visible=True)
        assert not dom.exists(automation, "[data-testid=node-context-save-prompt]")
        dom.click(automation, "[data-testid=node-context-metadata]")
        dom.wait_selector(automation, "[data-testid=viewer-metadata-panel]", f"{scope} frame source info drawer", visible=True)
        dom.wait_selector(automation, "[data-testid=viewer-derivation-operation]", f"{scope} frame derivation op", visible=True)
        wait_for(
            automation,
            "const p=document.querySelector('[data-testid=viewer-metadata-panel]');"
            "return Boolean(p&&p.getBoundingClientRect().width>120&&document.querySelector('[data-testid=viewer-parameter-source_duration]'));",
            f"{scope} frame 5 parameter rows",
        )
        _assert_localized_value(
            dom.text_of(automation, "[data-testid=viewer-metadata-panel] header span"),
            expected,
            "viewer_source_info_label",
            f"{scope} frame source info header",
        )
        _assert_localized_value(
            dom.text_of(automation, "[data-testid=viewer-derivation-operation] strong"),
            expected,
            "viewer_derivation_op_video_extract_frame",
            f"{scope} frame derivation op",
        )
        _assert_localized_value(
            dom.text_of(automation, "[data-testid=viewer-metadata-panel] table caption"),
            expected,
            "viewer_derivation_video_extract_frame_params",
            f"{scope} frame params caption",
        )
        _assert_localized_value(
            dom.text_of(automation, "[data-testid=viewer-parameter-frame_mode] th"),
            expected,
            "viewer_derivation_param_frame_mode",
            f"{scope} frame mode label",
        )
        _assert_localized_value(
            dom.text_of(automation, "[data-testid=viewer-parameter-frame_mode] td"),
            expected,
            "viewer_derivation_frame_mode_first",
            f"{scope} frame mode value",
        )
        _assert_localized_value(
            dom.text_of(automation, "[data-testid=viewer-parameter-timestamp_ms] th"),
            expected,
            "viewer_derivation_param_frame_timestamp",
            f"{scope} frame timestamp label",
        )
        _assert_localized_value(
            dom.text_of(automation, "[data-testid=viewer-parameter-source_video_size] th"),
            expected,
            "viewer_derivation_param_source_video_size",
            f"{scope} frame source video size label",
        )
        _assert_localized_value(
            dom.text_of(automation, "[data-testid=viewer-parameter-source_duration] th"),
            expected,
            "viewer_derivation_param_source_duration",
            f"{scope} frame source duration label",
        )
        _assert_localized_value(
            dom.text_of(automation, "[data-testid=metadata-input-0] small"),
            expected,
            "viewer_derivation_role_source_video",
            f"{scope} frame source video role",
        )
        if tag != "zh-Hans":
            assert_no_cjk(automation, f"{scope} frame source info drawer")
        assert_layout_clean(automation, f"{scope} frame source info drawer")
        assert_physical_dom_health(automation, f"{scope} frame source info drawer")
        _assert_viewer_drawer_no_overlap(automation, f"{scope} frame source info drawer")
        _close_localized_viewer(automation, f"{scope} frame source info")

        # 3. 打开视频节点大查看器：展开信息抽屉核验标题与圆钮零重叠无截断 + 展开圆钮菜单核验三项无溢出无漏翻
        card_rect = dom.rect_of(automation, f'[data-id="{video_node}"] .node-main-card')
        dom.double_click(
            automation,
            f'[data-id="{video_node}"] .node-main-card',
            point=(card_rect["left"] + card_rect["width"] * 0.82, card_rect["top"] + card_rect["height"] * 0.18),
        )
        dom.wait_selector(automation, "[data-testid=viewer-extract-frame-button]", f"{scope} viewer video extract orb", visible=True)
        dom.wait_selector(automation, "[data-testid=viewer-metadata-toggle]", f"{scope} viewer video info toggle", visible=True)
        dom.click(automation, "[data-testid=viewer-metadata-toggle]")
        dom.wait_selector(automation, "[data-testid=viewer-metadata-panel]", f"{scope} video info drawer", visible=True)
        dom.wait_dialog_settled(automation, "[data-testid=media-viewer]", f"{scope} video viewer modal settled")
        dom.wait_dialog_settled(automation, "[data-testid=viewer-metadata-panel]", f"{scope} video info drawer settled")
        _assert_viewer_drawer_no_overlap(automation, f"{scope} video viewer drawer")

        dom.click(automation, "[data-testid=viewer-extract-frame-button]")
        dom.wait_selector(automation, "[data-testid=viewer-extract-frame-menu]", f"{scope} viewer extract orb menu", visible=True)
        orb_cur = automation.eval(
            "const el=document.querySelector('[data-testid=viewer-extract-frame-current]');"
            "return {label:(el?.firstElementChild?.textContent||'').trim(),"
            "time:(document.querySelector('[data-testid=viewer-extract-frame-current-time]')?.textContent||'').trim()};"
        )
        _assert_localized_value(orb_cur["label"], expected, "canvas_menu_extract_frame_current", f"{scope} viewer current item")
        assert orb_cur["time"] == "00:00.0", (scope, orb_cur)
        _assert_localized_value(
            dom.text_of(automation, "[data-testid=viewer-extract-frame-first]"),
            expected,
            "canvas_menu_extract_frame_first",
            f"{scope} viewer first item",
        )
        _assert_localized_value(
            dom.text_of(automation, "[data-testid=viewer-extract-frame-last]"),
            expected,
            "canvas_menu_extract_frame_last",
            f"{scope} viewer last item",
        )
        menu_bounds = automation.eval(
            "const m=document.querySelector('[data-testid=viewer-extract-frame-menu]');"
            "const r=m.getBoundingClientRect();"
            "return {left:r.left,right:r.right,top:r.top,bottom:r.bottom,vw:innerWidth,vh:innerHeight,sw:m.scrollWidth,cw:m.clientWidth};"
        )
        assert menu_bounds["left"] >= -0.5 and menu_bounds["right"] <= menu_bounds["vw"] + 0.5, (scope, menu_bounds)
        assert menu_bounds["top"] >= -0.5 and menu_bounds["bottom"] <= menu_bounds["vh"] + 0.5, (scope, menu_bounds)
        assert menu_bounds["sw"] <= menu_bounds["cw"] + 1, (scope, menu_bounds)
        if tag != "zh-Hans":
            assert_no_cjk(automation, f"{scope} video viewer extract menu and drawer")
        assert_layout_clean(automation, f"{scope} video viewer extract menu and drawer")
        assert_physical_dom_health(automation, f"{scope} video viewer extract menu and drawer")
        dom.press_escape(automation, "[data-testid=viewer-extract-frame-menu]")
        dom.wait_selector(automation, "[data-testid=viewer-extract-frame-menu]", f"{scope} viewer extract orb menu closed", absent=True)
        _close_localized_viewer(automation, f"{scope} video viewer")
        dom.flush_pending(automation)
    finally:
        _close_localized_viewer(automation, f"{scope} cleanup")
        if project_id:
            cleanup_ids = [nid for nid in (video_node, frame_node) if nid]
            if cleanup_ids:
                dom.mygo_call(automation, "Projects.DeleteCanvasNodes", project_id, cleanup_ids)
                dom.flush_pending(automation)
                wait_for(
                    automation,
                    f"return {json.dumps(cleanup_ids)}.every(id=>!document.querySelector('[data-id=\"'+id+'\"]'));",
                    f"{scope} video extract fixture nodes removed",
                )
