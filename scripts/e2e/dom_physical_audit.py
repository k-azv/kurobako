"""纯物理 DOM 损坏审计探针与定点可点击命中测试

仅检查 3 项通用物理事实（视口溢出、可访问名称、文字硬裁切），
并提供基于 elementFromPoint 的关键控件定点可点击检查
"""

from __future__ import annotations

import json
from typing import Any, Sequence

from e2e.harness import Automation


# 浏览器端 JS 探针函数，返回当前作用域的 3 类物理违例
PHYSICAL_DOM_AUDIT_JS = r"""() => {
  const NAME_CONTROL_SELECTOR =
    'button, input:not([type="hidden"]), select, textarea, [role="button"], [role="slider"], [role="combobox"], [role="switch"], [role="checkbox"], [role="radio"]';
  const INTERACTIVE_CONTROL_SELECTOR =
    'button, a[href], input:not([type="hidden"]), select, textarea, [role="button"], [role="tab"], [role="menuitem"], [role="menuitemradio"], [role="menuitemcheckbox"], [role="option"], [role="slider"], [role="combobox"], [role="switch"], [role="checkbox"], [role="radio"]';
  const HARD_CLIP_SELECTOR = 'button, [role="tab"], [role="menuitem"], label';
  const SKIP_TAGS = new Set(["SCRIPT", "STYLE", "TEMPLATE", "NOSCRIPT", "BR", "OPTION", "INPUT", "TEXTAREA", "SELECT"]);

  const describe = (el) => ({
    tag: el.tagName.toLowerCase(),
    testid: el.getAttribute("data-testid") || "",
    role: el.getAttribute("role") || "",
    cls: String(el.className || "").slice(0, 100),
    text: (el.innerText || el.textContent || "").replace(/\s+/g, " ").trim().slice(0, 80),
  });

  const parseOpacity = (value) => {
    const n = Number.parseFloat(value);
    return Number.isFinite(n) ? Math.max(0, Math.min(1, n)) : 1;
  };

  const isSrOnly = (el) => {
    if (el.classList.contains("sr-only")) return true;
    const cs = getComputedStyle(el);
    if (cs.clip === "rect(0px, 0px, 0px, 0px)" || cs.clipPath === "inset(50%)") return true;
    const r = el.getBoundingClientRect();
    return (
      r.width <= 1 &&
      r.height <= 1 &&
      (cs.overflowX === "hidden" || cs.overflowX === "clip") &&
      (cs.overflowY === "hidden" || cs.overflowY === "clip")
    );
  };

  const isVisible = (el) => {
    if (!el || !(el instanceof Element)) return false;
    if (el.closest("[hidden], [inert], [aria-hidden='true']")) return false;
    if (!el.getClientRects().length) return false;
    const rect = el.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return false;
    let cur = el;
    while (cur && cur instanceof Element) {
      const cs = getComputedStyle(cur);
      if (cs.display === "none" || cs.visibility === "hidden" || cs.visibility === "collapse") return false;
      if (parseOpacity(cs.opacity) <= 0) return false;
      cur = cur.parentElement;
    }
    return true;
  };

  const getStackZ = (el) => {
    let best = 0;
    let cur = el;
    while (cur && cur !== document.body && cur instanceof Element) {
      const cs = getComputedStyle(cur);
      if (cs.zIndex !== "auto" && cs.position !== "static") {
        const z = Number.parseInt(cs.zIndex, 10);
        if (Number.isFinite(z)) best = z;
      }
      cur = cur.parentElement;
    }
    return best;
  };

  const resolveScope = () => {
    const dialogs = [...document.querySelectorAll('[role="dialog"]')].filter((d) => isVisible(d));
    if (dialogs.length === 0) return { el: document.body, kind: "body" };
    let top = dialogs[0];
    let topZ = getStackZ(top);
    for (let i = 1; i < dialogs.length; i += 1) {
      const z = getStackZ(dialogs[i]);
      if (z >= topZ) {
        top = dialogs[i];
        topZ = z;
      }
    }
    return { el: top, kind: "dialog" };
  };

  const getScrollClippedRect = (el) => {
    const raw = el.getBoundingClientRect();
    let left = raw.left;
    let right = raw.right;
    let top = raw.top;
    let bottom = raw.bottom;
    let cur = el.parentElement;
    while (cur && cur !== document.documentElement) {
      const cs = getComputedStyle(cur);
      const isCanvasClip = cur.classList.contains("react-flow");
      const clipX = cs.overflowX === "auto" || cs.overflowX === "scroll" || isCanvasClip;
      const clipY = cs.overflowY === "auto" || cs.overflowY === "scroll" || isCanvasClip;
      if (clipX || clipY) {
        const ar = cur.getBoundingClientRect();
        if (clipX) {
          left = Math.max(left, ar.left);
          right = Math.min(right, ar.right);
        }
        if (clipY) {
          top = Math.max(top, ar.top);
          bottom = Math.min(bottom, ar.bottom);
        }
      }
      cur = cur.parentElement;
    }
    return { left, right, top, bottom, width: Math.max(0, right - left), height: Math.max(0, bottom - top) };
  };

  const getVisibleText = (root) => {
    const parts = [];
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    while (walker.nextNode()) {
      const node = walker.currentNode;
      const parent = node.parentElement;
      if (!parent) continue;
      if (parent.closest("script, style, template, noscript, option, [hidden], [aria-hidden='true']")) continue;
      let invisible = false;
      let cur = parent;
      while (cur && cur instanceof Element) {
        const cs = getComputedStyle(cur);
        if (cs.display === "none" || cs.visibility === "hidden" || cs.visibility === "collapse") {
          invisible = true;
          break;
        }
        if (cur === root) break;
        cur = cur.parentElement;
      }
      if (invisible) continue;
      const val = (node.nodeValue || "").trim();
      if (val) parts.push(val);
    }
    return parts.join(" ").trim();
  };

  const hasAccessibleName = (el) => {
    const ariaLabel = (el.getAttribute("aria-label") || "").trim();
    if (ariaLabel) return true;
    const labelledBy = (el.getAttribute("aria-labelledby") || "").trim();
    if (labelledBy) {
      const resolved = labelledBy
        .split(/\s+/)
        .map((id) => (document.getElementById(id)?.textContent || "").trim())
        .filter(Boolean)
        .join(" ");
      if (resolved) return true;
    }
    const title = (el.getAttribute("title") || "").trim();
    if (title) return true;
    if ("labels" in el && el.labels && el.labels.length > 0) {
      for (const lbl of el.labels) {
        if (getVisibleText(lbl)) return true;
      }
    }
    if (el.id) {
      const extLabel = document.querySelector(`label[for="${CSS.escape(el.id)}"]`);
      if (extLabel && getVisibleText(extLabel)) return true;
    }
    const wrapLabel = el.closest("label");
    if (wrapLabel && getVisibleText(wrapLabel)) return true;
    const tag = el.tagName;
    if (tag === "INPUT") {
      const inputType = (el.getAttribute("type") || "text").toLowerCase();
      if (inputType === "submit" || inputType === "reset") {
        return !el.hasAttribute("value") || Boolean((el.getAttribute("value") || "").trim());
      }
      if (inputType === "button") {
        return Boolean((el.getAttribute("value") || "").trim());
      }
      return false;
    }
    if (tag === "SELECT" || tag === "TEXTAREA") return false;
    return getVisibleText(el).length > 0;
  };

  const hasSelfEllipsis = (el) => getComputedStyle(el).textOverflow === "ellipsis";

  const hasSelfLineClamp = (el) => {
    const clamp = getComputedStyle(el).webkitLineClamp;
    return Boolean(clamp && clamp !== "none" && clamp !== "0");
  };

  const scopeInfo = resolveScope();
  const scope = scopeInfo.el;
  const vw = window.innerWidth;
  const vh = window.innerHeight;
  const violations = [];

  // 1. viewport-overflow
  for (const el of scope.querySelectorAll(INTERACTIVE_CONTROL_SELECTOR)) {
    if (!isVisible(el) || isSrOnly(el)) continue;
    const clipped = getScrollClippedRect(el);
    if (clipped.width <= 0 || clipped.height <= 0) continue;
    if (clipped.left < -2 || clipped.right > vw + 2 || clipped.top < -2 || clipped.bottom > vh + 2) {
      violations.push({
        kind: "viewport-overflow",
        rect: {
          left: Math.round(clipped.left * 10) / 10,
          right: Math.round(clipped.right * 10) / 10,
          top: Math.round(clipped.top * 10) / 10,
          bottom: Math.round(clipped.bottom * 10) / 10,
        },
        viewport: { width: vw, height: vh },
        ...describe(el),
      });
    }
  }

  // 2. accessible-name
  for (const el of scope.querySelectorAll(NAME_CONTROL_SELECTOR)) {
    if (!isVisible(el)) continue;
    if (!hasAccessibleName(el)) {
      violations.push({
        kind: "accessible-name",
        ...describe(el),
      });
    }
  }

  // 3. hard-clipped-control
  const checkedHardClip = new Set();
  for (const control of scope.querySelectorAll(HARD_CLIP_SELECTOR)) {
    if (!isVisible(control) || isSrOnly(control)) continue;
    for (const el of [control, ...control.querySelectorAll("*")]) {
      if (checkedHardClip.has(el)) continue;
      checkedHardClip.add(el);
      if (SKIP_TAGS.has(el.tagName) || el.closest("svg")) continue;
      if (!isVisible(el) || isSrOnly(el)) continue;
      if (!(el.innerText || "").trim()) continue;
      const cs = getComputedStyle(el);
      if (
        (cs.overflowX === "hidden" || cs.overflowX === "clip") &&
        el.clientWidth > 2 &&
        el.scrollWidth > el.clientWidth + 2 &&
        !hasSelfEllipsis(el)
      ) {
        violations.push({
          kind: "hard-clipped-control",
          axis: "x",
          scroll: el.scrollWidth,
          client: el.clientWidth,
          overflowX: cs.overflowX,
          ...describe(el),
        });
      }
      if (
        (cs.overflowY === "hidden" || cs.overflowY === "clip") &&
        el.clientHeight > 2 &&
        el.scrollHeight > el.clientHeight + 2 &&
        !hasSelfLineClamp(el)
      ) {
        violations.push({
          kind: "hard-clipped-control",
          axis: "y",
          scroll: el.scrollHeight,
          client: el.clientHeight,
          overflowY: cs.overflowY,
          ...describe(el),
        });
      }
    }
  }

  return {
    scope: { kind: scopeInfo.kind, ...describe(scope) },
    viewport: { width: vw, height: vh },
    violations: violations.slice(0, 40),
  };
}"""


CONTROL_HIT_TEST_JS = r"""(selectors) => {
  const vw = window.innerWidth;
  const vh = window.innerHeight;
  const describe = (el) =>
    el
      ? {
          tag: el.tagName.toLowerCase(),
          testid: el.getAttribute("data-testid") || "",
          cls: String(el.className || "").slice(0, 80),
        }
      : null;
  const isVisible = (el) => {
    if (!el || !el.getClientRects().length) return false;
    const cs = getComputedStyle(el);
    return cs.display !== "none" && cs.visibility !== "hidden" && cs.visibility !== "collapse";
  };
  const failures = [];
  for (const selector of selectors) {
    const matches = [...document.querySelectorAll(selector)];
    if (!matches.length) {
      failures.push({ kind: "missing", selector });
      continue;
    }
    for (const el of matches) {
      if (!isVisible(el)) {
        failures.push({ kind: "hidden", selector, target: describe(el) });
        continue;
      }
      const r = el.getBoundingClientRect();
      if (r.width <= 0 || r.height <= 0) {
        failures.push({ kind: "collapsed", selector, target: describe(el) });
        continue;
      }
      const cx = r.left + r.width / 2;
      const cy = r.top + r.height / 2;
      if (cx < 0 || cx > vw || cy < 0 || cy > vh) {
        failures.push({
          kind: "outside-viewport",
          selector,
          point: { x: Math.round(cx), y: Math.round(cy) },
          viewport: { width: vw, height: vh },
          target: describe(el),
        });
        continue;
      }
      const hit = document.elementFromPoint(cx, cy);
      if (!hit || (hit !== el && !el.contains(hit))) {
        failures.push({
          kind: "obscured",
          selector,
          point: { x: Math.round(cx), y: Math.round(cy) },
          target: describe(el),
          hit: describe(hit),
        });
      }
    }
  }
  return failures;
}"""


def audit_physical_dom(automation: Automation) -> dict[str, Any]:
    """在当前浏览器页面运行物理 DOM 审计探针并返回结构化报告"""
    return automation.eval(f"return ({PHYSICAL_DOM_AUDIT_JS})();")


def assert_physical_dom_health(automation: Automation, label: str) -> dict[str, Any]:
    """执行物理 DOM 审计并在存在违例时抛出断言错误"""
    report = audit_physical_dom(automation)
    violations = report.get("violations") or []
    if violations:
        raise AssertionError(
            f"physical DOM violations on {label}: {json.dumps(violations, ensure_ascii=False)}"
        )
    return report


def assert_controls_clickable(
    automation: Automation, label: str, selectors: Sequence[str]
) -> None:
    """检查指定关键操作控件可见、位于视口内且中心点不被其他层遮挡"""
    failures = automation.eval(f"return ({CONTROL_HIT_TEST_JS})({json.dumps(list(selectors))});")
    if failures:
        raise AssertionError(
            f"controls not clickable on {label}: {json.dumps(failures, ensure_ascii=False)}"
        )
