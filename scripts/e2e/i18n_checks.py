"""共享多语言扫描原语与项目卡片查询辅助"""

from __future__ import annotations

import json

from e2e.dom_physical_audit import assert_physical_dom_health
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


def assert_no_cjk(automation: Automation, label: str) -> None:
    offenders = automation.eval(CJK_SCAN_JS)
    if offenders:
        raise AssertionError(f"hardcoded Chinese UI text remains on {label}: {offenders}")


def assert_layout_clean(automation: Automation, label: str) -> None:
    assert_physical_dom_health(automation, label)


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
