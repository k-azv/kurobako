"""共享多语言扫描原语与项目管理文案/布局双语验收流程"""

from __future__ import annotations

import json
from typing import Any

from e2e import dom
from e2e.harness import Automation, wait_for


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
  ".react-flow__node", "[data-testid=node-configuration-dock]", "[data-testid=configuration-footer]",
  "[data-testid=configuration-mode-tabs]", "[data-testid=media-viewer]",
  "[data-testid=viewer-stage-tools]", "[data-testid=viewer-footer]",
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

    def _read_tooltip(selector: str, label: str) -> str:
        automation.eval(
            f"const el=document.querySelector({json.dumps(selector)});if(!el)throw new Error('missing '+{json.dumps(selector)});"
            "const r=el.getBoundingClientRect();"
            "const opts={bubbles:true,cancelable:true,view:window,clientX:r.left+r.width/2,clientY:r.top+r.height/2,pointerType:'mouse'};"
            "el.dispatchEvent(new PointerEvent('pointerover',opts));"
            "el.dispatchEvent(new MouseEvent('mouseover',opts));"
            "el.dispatchEvent(new PointerEvent('pointerenter',{...opts,bubbles:false}));"
            "el.dispatchEvent(new MouseEvent('mouseenter',{...opts,bubbles:false}));"
            "el.dispatchEvent(new PointerEvent('pointermove',opts));"
            "el.dispatchEvent(new MouseEvent('mousemove',opts));"
            "return true;"
        )
        wait_for(
            automation,
            "const ts=document.querySelectorAll('.ui-tooltip-popup');return ts.length>0 && ts[ts.length-1].textContent.trim().length>0;",
            label,
            timeout=5.0,
        )
        text = automation.eval(
            "const ts=document.querySelectorAll('.ui-tooltip-popup');return ts[ts.length-1]?.textContent??'';"
        )
        automation.eval(
            f"const el=document.querySelector({json.dumps(selector)});"
            "const opts={bubbles:true,cancelable:true,view:window,pointerType:'mouse'};"
            "el?.dispatchEvent(new PointerEvent('pointerout',opts));"
            "el?.dispatchEvent(new MouseEvent('mouseout',opts));"
            "el?.dispatchEvent(new PointerEvent('pointerleave',{...opts,bubbles:false}));"
            "el?.dispatchEvent(new MouseEvent('mouseleave',{...opts,bubbles:false}));return true;"
        )
        wait_for(
            automation,
            "return document.querySelectorAll('.ui-tooltip-popup').length===0;",
            f"{label} closed",
            timeout=5.0,
        )
        return text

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
    updated_tooltip = _read_tooltip(
        f'[data-testid="project-card-{project_id}"] [data-testid="project-card-updated"]',
        f"{tag} project card updated tooltip",
    )
    assert updated_tooltip.startswith(expected["card_updated_title_prefix"]) and (
        "\n" + expected["card_created_title_prefix"]
    ) in updated_tooltip, updated_tooltip
    pin_tooltip = _read_tooltip(
        f'[data-testid="project-card-pin-{project_id}"]',
        f"{tag} project card pin tooltip",
    )
    assert pin_tooltip == expected["pin"], pin_tooltip
    assert card["pinAria"] == expected["pin_aria"].format(name=project_name), card
    assert card["pinPressed"] == "false", card
    more_tooltip = _read_tooltip(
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
    unpin_tooltip = _read_tooltip(
        f'[data-testid="project-card-pin-{project_id}"]',
        f"{tag} project card unpin tooltip",
    )
    assert unpin_tooltip == expected["unpin"], unpin_tooltip
    if tag == "en":
        assert_no_cjk(automation, "en pinned sections")
    assert_layout_clean(automation, f"{tag} pinned sections")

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
    dom.click(automation, "[data-testid=delete-project-open]")
    dom.wait_selector(automation, "[data-testid=delete-project-dialog]", f"{tag} blocked dialog closed", absent=True)
    wait_for(
        automation,
        f"return document.querySelector('[data-testid=\"workspace\"]')?.dataset.projectId==={json.dumps(project_id)};",
        f"{tag} blocked open project workspace",
    )
