"""双视口纯物理 DOM 损坏审计探针与 Python 断言入口

仅检查 5 项零歧义物理事实（视口溢出、可访问名称、对比度与无衬底背景、容器溢出与无省略号硬裁切、同层控件碰撞），
并额外输出非阻断诊断指标（可见圆钮数、一级菜单项数）
"""

from __future__ import annotations

import json
from typing import Any, Sequence

from e2e.harness import Automation


# 项目卡片整卡点击热区刻意铺在置顶与更多按钮下方，属预期叠层而非误碰撞
PROJECT_CARD_OVERLAP_PAIRS: tuple[tuple[str, str], ...] = (
    ('[data-testid^="open-project-"]', '[data-testid^="project-card-pin-"]'),
    ('[data-testid^="open-project-"]', '[data-testid^="project-card-more-"]'),
)

# 独立可复用的浏览器端 JS 探针函数，接受可选 options 对象并返回结构化 JSON
PHYSICAL_DOM_AUDIT_JS = r"""(options = {}) => {
  const opts = options && typeof options === "object" ? options : {};
  const allowOverlapPairs = Array.isArray(opts.allowOverlapPairs) ? opts.allowOverlapPairs : [];
  const rootSelector = typeof opts.rootSelector === "string" && opts.rootSelector ? opts.rootSelector : null;
  const BASE_BG = { r: 8, g: 9, b: 12, a: 1 };
  const MIN_BACKING_ALPHA = 0.55;

  const NAME_CONTROL_SELECTOR =
    'button, input:not([type="hidden"]), select, textarea, [role="button"], [role="slider"], [role="combobox"], [role="switch"], [role="checkbox"], [role="radio"]';
  const COLLISION_CONTROL_SELECTOR =
    'button, a[href], input:not([type="hidden"]), select, textarea, [role="button"], [role="tab"], [role="menuitem"], [role="menuitemradio"], [role="menuitemcheckbox"], [role="option"], [role="slider"], [role="combobox"], [role="switch"], [role="checkbox"], [role="radio"]';
  const HARD_CLIP_SELECTOR = 'button, [role="tab"], [role="menuitem"], label';
  const CANVAS_WORLD_LAYERS =
    ".react-flow__viewport, .react-flow__nodes, .react-flow__edges, .react-flow__edgelabel-renderer, .react-flow__pane, .react-flow__renderer, .react-flow__handle";
  const SKIP_SPILL_TAGS = new Set(["SCRIPT", "STYLE", "TEMPLATE", "NOSCRIPT", "BR", "OPTION", "INPUT", "TEXTAREA", "SELECT"]);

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

  const parseChannel = (token) => {
    const raw = token.trim();
    if (raw.endsWith("%")) return Math.max(0, Math.min(255, (Number.parseFloat(raw) / 100) * 255));
    return Math.max(0, Math.min(255, Number.parseFloat(raw)));
  };

  const parseAlpha = (token) => {
    if (!token) return 1;
    const raw = token.trim();
    if (raw.endsWith("%")) return Math.max(0, Math.min(1, Number.parseFloat(raw) / 100));
    return Math.max(0, Math.min(1, Number.parseFloat(raw)));
  };

  const parseColor = (raw) => {
    if (!raw) return null;
    const s = String(raw).trim().toLowerCase();
    if (s === "transparent") return { r: 0, g: 0, b: 0, a: 0 };
    const rgbMatch = s.match(/^rgba?\(([^)]+)\)$/);
    if (rgbMatch) {
      const body = rgbMatch[1].trim();
      if (body.includes("/")) {
        const [rgbPart, alphaPart] = body.split("/");
        const ch = rgbPart.trim().split(/\s+/);
        if (ch.length < 3) return null;
        return { r: parseChannel(ch[0]), g: parseChannel(ch[1]), b: parseChannel(ch[2]), a: parseAlpha(alphaPart) };
      }
      const parts = body.split(/[,\s]+/).filter(Boolean);
      if (parts.length < 3) return null;
      return {
        r: parseChannel(parts[0]),
        g: parseChannel(parts[1]),
        b: parseChannel(parts[2]),
        a: parts.length >= 4 ? parseAlpha(parts[3]) : 1,
      };
    }
    const srgbMatch = s.match(/^color\(srgb\s+([^)]+)\)$/);
    if (srgbMatch) {
      const [rgbPart, alphaPart] = srgbMatch[1].split("/");
      const ch = rgbPart.trim().split(/\s+/);
      if (ch.length < 3) return null;
      const unit = (v) => {
        const t = v.trim();
        const n = t.endsWith("%") ? Number.parseFloat(t) / 100 : Number.parseFloat(t);
        return Math.max(0, Math.min(255, n * 255));
      };
      return { r: unit(ch[0]), g: unit(ch[1]), b: unit(ch[2]), a: parseAlpha(alphaPart) };
    }
    return null;
  };

  const blend = (fg, bg, alpha) => {
    const a = Math.max(0, Math.min(1, alpha));
    return {
      r: fg.r * a + bg.r * (1 - a),
      g: fg.g * a + bg.g * (1 - a),
      b: fg.b * a + bg.b * (1 - a),
      a: 1,
    };
  };

  const luminance = (c) => {
    const toLin = (v) => {
      const s = v / 255;
      return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
    };
    return 0.2126 * toLin(c.r) + 0.7152 * toLin(c.g) + 0.0722 * toLin(c.b);
  };

  const contrastRatio = (c1, c2) => {
    const l1 = luminance(c1);
    const l2 = luminance(c2);
    const hi = Math.max(l1, l2);
    const lo = Math.min(l1, l2);
    return (hi + 0.05) / (lo + 0.05);
  };

  const isSrOnly = (el) => {
    if (el.classList.contains("sr-only")) return true;
    const cs = getComputedStyle(el);
    if (cs.clip === "rect(0px, 0px, 0px, 0px)" || cs.clipPath === "inset(50%)") return true;
    const r = el.getBoundingClientRect();
    return r.width <= 1 && r.height <= 1 && (cs.overflowX === "hidden" || cs.overflowX === "clip") && (cs.overflowY === "hidden" || cs.overflowY === "clip");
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
    if (rootSelector) {
      const explicit = document.querySelector(rootSelector);
      if (explicit) return { el: explicit, kind: "selector" };
    }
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

  const getClippedRect = (el, onlyScrollAncestors = false) => {
    const raw = el.getBoundingClientRect();
    let left = raw.left;
    let right = raw.right;
    let top = raw.top;
    let bottom = raw.bottom;
    let cur = el.parentElement;
    while (cur && cur !== document.documentElement) {
      const cs = getComputedStyle(cur);
      const isCanvasClip = cur.classList.contains("react-flow");
      const clipX =
        cs.overflowX === "auto" ||
        cs.overflowX === "scroll" ||
        isCanvasClip ||
        (!onlyScrollAncestors && (cs.overflowX === "hidden" || cs.overflowX === "clip"));
      const clipY =
        cs.overflowY === "auto" ||
        cs.overflowY === "scroll" ||
        isCanvasClip ||
        (!onlyScrollAncestors && (cs.overflowY === "hidden" || cs.overflowY === "clip"));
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
    return { left, right, top, bottom, width: Math.max(0, right - left), height: Math.max(0, bottom - top), raw };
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

  const getLowestCommonAncestor = (a, b) => {
    const ancestors = new Set();
    let cur = a;
    while (cur && cur instanceof Element) {
      ancestors.add(cur);
      cur = cur.parentElement;
    }
    cur = b;
    while (cur && cur instanceof Element) {
      if (ancestors.has(cur)) return cur;
      cur = cur.parentElement;
    }
    return document.documentElement;
  };

  const getRelativeStackZ = (el, lca) => {
    const pathFromLca = [];
    let cur = el;
    while (cur && cur !== lca && cur instanceof Element) {
      pathFromLca.push(cur);
      cur = cur.parentElement;
    }
    for (let i = pathFromLca.length - 1; i >= 0; i -= 1) {
      const node = pathFromLca[i];
      const cs = getComputedStyle(node);
      if (cs.zIndex === "auto") continue;
      const parentDisplay = node.parentElement ? getComputedStyle(node.parentElement).display : "";
      const isFlexOrGridItem =
        parentDisplay === "flex" ||
        parentDisplay === "inline-flex" ||
        parentDisplay === "grid" ||
        parentDisplay === "inline-grid";
      if (cs.position !== "static" || isFlexOrGridItem) {
        const z = Number.parseInt(cs.zIndex, 10);
        if (Number.isFinite(z)) return z;
      }
    }
    return 0;
  };

  const isDisabledControl = (el) =>
    Boolean(el.closest('[aria-disabled="true"], button:disabled, input:disabled, select:disabled, textarea:disabled, fieldset:disabled'));

  const isAllowedOverlap = (a, b) => {
    for (const pair of allowOverlapPairs) {
      if (!Array.isArray(pair) || pair.length !== 2) continue;
      const [selA, selB] = pair;
      if ((a.matches(selA) && b.matches(selB)) || (a.matches(selB) && b.matches(selA))) return true;
    }
    return false;
  };

  const scopeInfo = resolveScope();
  const scope = scopeInfo.el;
  const vw = window.innerWidth;
  const vh = window.innerHeight;
  const violations = [];

  // 1. viewport-overflow
  const scopeInteractives = [...scope.querySelectorAll(COLLISION_CONTROL_SELECTOR)].filter(
    (el) => isVisible(el) && !isSrOnly(el),
  );
  for (const el of scopeInteractives) {
    const clipped = getClippedRect(el, true);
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

  const isPositionedWithin = (node, lca) => {
    let cur = node;
    while (cur && cur !== lca && cur instanceof Element) {
      if (getComputedStyle(cur).position !== "static") return true;
      cur = cur.parentElement;
    }
    return false;
  };

  const isPaintedBelow = (target, ref) => {
    if (target === ref || ref.contains(target)) return false;
    if (target.contains(ref)) return true;
    const lca = getLowestCommonAncestor(target, ref);
    const zTarget = getRelativeStackZ(target, lca);
    const zRef = getRelativeStackZ(ref, lca);
    if (zTarget !== zRef) return zTarget < zRef;
    const targetPos = isPositionedWithin(target, lca);
    const refPos = isPositionedWithin(ref, lca);
    if (targetPos !== refPos) return refPos;
    return Boolean(target.compareDocumentPosition(ref) & Node.DOCUMENT_POSITION_FOLLOWING);
  };

  // 3. contrast (WCAG AA + unbacked gradient/media check)
  const pointerNoneMedia = [];
  for (const media of document.querySelectorAll("canvas, video, img")) {
    if (getComputedStyle(media).pointerEvents !== "none" || !isVisible(media)) continue;
    pointerNoneMedia.push({ el: media, rect: media.getBoundingClientRect() });
  }
  const textOwners = new Set();
  const textWalker = document.createTreeWalker(scope, NodeFilter.SHOW_TEXT);
  while (textWalker.nextNode()) {
    const node = textWalker.currentNode;
    if (!(node.nodeValue || "").trim()) continue;
    const parent = node.parentElement;
    if (!parent || parent.closest("svg") || SKIP_SPILL_TAGS.has(parent.tagName)) continue;
    textOwners.add(parent);
  }
  for (const el of textOwners) {
    if (!isVisible(el) || isSrOnly(el) || isDisabledControl(el)) continue;
    const elRect = el.getBoundingClientRect();
    const csEl = getComputedStyle(el);
    const fgRaw = parseColor(csEl.color);
    if (!fgRaw || fgRaw.a <= 0) continue;

    const chain = [];
    let cur = el;
    while (cur && cur instanceof Element) {
      chain.push(cur);
      cur = cur.parentElement;
    }
    const ancestorSet = new Set(chain);
    const ordered = chain.slice().reverse();

    let cumOpacity = 1;
    let effectiveBg = { ...BASE_BG };
    const nodeOpacity = new Map();
    for (const node of ordered) {
      const cs = getComputedStyle(node);
      const selfOp = parseOpacity(cs.opacity);
      cumOpacity *= selfOp;
      nodeOpacity.set(node, cumOpacity);
      const bg = parseColor(cs.backgroundColor);
      if (bg && bg.a > 0) {
        effectiveBg = blend(bg, effectiveBg, bg.a * cumOpacity);
      }
    }

    const getCumulativeOpacity = (node) => {
      if (nodeOpacity.has(node)) return nodeOpacity.get(node);
      let op = 1;
      let cursor = node;
      while (cursor && cursor instanceof Element) {
        if (nodeOpacity.has(cursor)) {
          op *= nodeOpacity.get(cursor);
          break;
        }
        op *= parseOpacity(getComputedStyle(cursor).opacity);
        cursor = cursor.parentElement;
      }
      nodeOpacity.set(node, op);
      return op;
    };

    const backingAlphaBetween = (target, priorAlpha, onlyPointerNone) => {
      let alpha = priorAlpha;
      if (alpha >= MIN_BACKING_ALPHA) return alpha;
      const lca = getLowestCommonAncestor(el, target);
      for (let k = 1; k < chain.length; k += 1) {
        const anc = chain[k];
        if (anc === lca || anc === target) break;
        const acs = getComputedStyle(anc);
        if (onlyPointerNone && acs.pointerEvents !== "none") continue;
        const abg = parseColor(acs.backgroundColor);
        if (abg && abg.a > 0) {
          alpha = 1 - (1 - alpha) * (1 - abg.a * getCumulativeOpacity(anc));
          if (alpha >= MIN_BACKING_ALPHA) return alpha;
        }
      }
      return alpha;
    };

    // 先检查祖先链（含 pointer-events: none 遮罩层）尚未被内层实色背景覆盖的 backgroundImage
    let ancestorAlpha = 0;
    let unbacked = null;
    for (const node of chain) {
      const ncs = getComputedStyle(node);
      if (ncs.backgroundImage && ncs.backgroundImage !== "none") {
        unbacked = {
          reason: "background-image",
          image: ncs.backgroundImage.slice(0, 80),
          scrimAlpha: Math.round(ancestorAlpha * 100) / 100,
        };
        break;
      }
      const nbg = parseColor(ncs.backgroundColor);
      if (nbg && nbg.a > 0) {
        ancestorAlpha = 1 - (1 - ancestorAlpha) * (1 - nbg.a * getCumulativeOpacity(node));
        if (ancestorAlpha >= MIN_BACKING_ALPHA) break;
      }
    }

    const selfBg = parseColor(csEl.backgroundColor);
    const selfAlpha = selfBg && selfBg.a > 0 ? selfBg.a * cumOpacity : 0;
    const cx = elRect.left + elRect.width / 2;
    const cy = elRect.top + elRect.height / 2;
    const inViewport = cx >= 0 && cx <= vw && cy >= 0 && cy <= vh;

    if (inViewport) {
      const stack = document.elementsFromPoint(cx, cy);
      const startIdx = stack.findIndex((entry) => entry === el || el.contains(entry));
      const stackAfter = stack
        .slice(startIdx >= 0 ? startIdx + 1 : 0)
        .filter(
          (under) =>
            under instanceof Element &&
            under !== el &&
            !el.contains(under) &&
            (startIdx >= 0 || isPaintedBelow(under, el)),
        );

      if (!unbacked) {
        // 按真实绘制顺序穿透 elementsFromPoint 检查兄弟媒体/背景图，并与 pointer-events: none 祖先衬底合算
        let stackAlpha = selfAlpha;
        for (const under of stackAfter) {
          if (stackAlpha >= MIN_BACKING_ALPHA) break;
          const tag = under.tagName;
          if ((tag === "VIDEO" || tag === "IMG" || tag === "CANVAS") && isVisible(under)) {
            const betweenAlpha = backingAlphaBetween(under, stackAlpha, true);
            if (betweenAlpha < MIN_BACKING_ALPHA) {
              unbacked = {
                reason: "media",
                mediaTag: tag.toLowerCase(),
                scrimAlpha: Math.round(betweenAlpha * 100) / 100,
              };
            }
            break;
          }
          const ucs = getComputedStyle(under);
          if (ucs.backgroundImage && ucs.backgroundImage !== "none") {
            const betweenAlpha = backingAlphaBetween(under, stackAlpha, true);
            if (betweenAlpha < MIN_BACKING_ALPHA) {
              unbacked = {
                reason: "background-image",
                image: ucs.backgroundImage.slice(0, 80),
                scrimAlpha: Math.round(betweenAlpha * 100) / 100,
              };
            }
            break;
          }
          const ubg = parseColor(ucs.backgroundColor);
          if (ubg && ubg.a > 0) {
            stackAlpha = 1 - (1 - stackAlpha) * (1 - ubg.a * getCumulativeOpacity(under));
          }
        }
      }

      if (!unbacked && pointerNoneMedia.length > 0) {
        for (const entry of pointerNoneMedia) {
          const media = entry.el;
          if (media === el || el.contains(media)) continue;
          const mr = entry.rect;
          if (cx < mr.left || cx > mr.right || cy < mr.top || cy > mr.bottom) continue;
          if (!isPaintedBelow(media, el)) continue;
          let betweenAlpha = backingAlphaBetween(media, selfAlpha, false);
          if (betweenAlpha < MIN_BACKING_ALPHA) {
            for (const under of stackAfter) {
              if (ancestorSet.has(under) || !isPaintedBelow(media, under)) continue;
              const ubg = parseColor(getComputedStyle(under).backgroundColor);
              if (ubg && ubg.a > 0) {
                betweenAlpha = 1 - (1 - betweenAlpha) * (1 - ubg.a * getCumulativeOpacity(under));
                if (betweenAlpha >= MIN_BACKING_ALPHA) break;
              }
            }
          }
          if (betweenAlpha < MIN_BACKING_ALPHA) {
            unbacked = {
              reason: "media",
              mediaTag: media.tagName.toLowerCase(),
              scrimAlpha: Math.round(betweenAlpha * 100) / 100,
            };
            break;
          }
        }
      }

      // 存在非祖先实色/半透明背景层时按真实绘制顺序重算 effectiveBg，避免误用 body 底色
      const hasNonAncestorBg = stackAfter.some((under) => {
        if (ancestorSet.has(under)) return false;
        const ubg = parseColor(getComputedStyle(under).backgroundColor);
        return Boolean(ubg && ubg.a > 0);
      });
      if (!unbacked && hasNonAncestorBg) {
        const paintOrder = stackAfter.slice().reverse();
        for (const anc of ordered) {
          if (anc === el || paintOrder.includes(anc)) continue;
          const insertIdx = paintOrder.findIndex((item) => isPaintedBelow(anc, item));
          if (insertIdx >= 0) paintOrder.splice(insertIdx, 0, anc);
          else paintOrder.push(anc);
        }
        paintOrder.push(el);
        effectiveBg = { ...BASE_BG };
        for (const node of paintOrder) {
          const bg = parseColor(getComputedStyle(node).backgroundColor);
          if (bg && bg.a > 0) {
            effectiveBg = blend(bg, effectiveBg, bg.a * getCumulativeOpacity(node));
          }
        }
      }
    }

    if (unbacked) {
      violations.push({
        kind: "contrast-unbacked-background",
        ...unbacked,
        ...describe(el),
      });
      continue;
    }

    const fg = blend(fgRaw, effectiveBg, fgRaw.a * cumOpacity);
    const ratio = contrastRatio(fg, effectiveBg);
    const fontSize = Number.parseFloat(csEl.fontSize) || 14;
    const fontWeight = Number.parseInt(csEl.fontWeight, 10) || 400;
    const isLarge = fontSize >= 24 || (fontSize >= 18.66 && fontWeight >= 700);
    const minRatio = isLarge ? 3.0 : 4.5;
    if (ratio < minRatio) {
      violations.push({
        kind: "contrast",
        ratio: Math.round(ratio * 100) / 100,
        minRatio,
        fontSize,
        fontWeight,
        fg: `rgb(${Math.round(fg.r)},${Math.round(fg.g)},${Math.round(fg.b)})`,
        bg: `rgb(${Math.round(effectiveBg.r)},${Math.round(effectiveBg.g)},${Math.round(effectiveBg.b)})`,
        ...describe(el),
      });
    }
  }

  // 4. overflow-spill-and-hard-clip
  // 排除仅由 opacity:0 浮层、隐藏子节点或连接锚点 ::before 热区拉大的 scrollWidth/Height
  const hasVisibleSpill = (container, axis) => {
    const er = container.getBoundingClientRect();
    const exceeds = (r) =>
      axis === "x" ? r.right > er.right + 8 || r.left < er.left - 8 : r.bottom > er.bottom + 8 || r.top < er.top - 8;
    for (const node of container.childNodes) {
      if (node.nodeType !== Node.TEXT_NODE || !(node.nodeValue || "").trim()) continue;
      const range = document.createRange();
      range.selectNodeContents(node);
      if (exceeds(range.getBoundingClientRect())) return true;
    }
    for (const child of container.querySelectorAll("*")) {
      if (SKIP_SPILL_TAGS.has(child.tagName) || child.closest("svg") || child.closest(".react-flow__handle")) continue;
      if (!isVisible(child) || isSrOnly(child)) continue;
      let clippedByInner = false;
      let anc = child.parentElement;
      while (anc && anc !== container) {
        const acs = getComputedStyle(anc);
        const ov = axis === "x" ? acs.overflowX : acs.overflowY;
        if (ov === "hidden" || ov === "clip" || ov === "auto" || ov === "scroll") {
          clippedByInner = true;
          break;
        }
        anc = anc.parentElement;
      }
      if (clippedByInner) continue;
      const dr = child.getBoundingClientRect();
      // 跨边框居中的 resize 手柄属于控件热区而非内容溢出
      const ccs = getComputedStyle(child);
      if (
        ccs.position === "absolute" &&
        /resize$/.test(ccs.cursor) &&
        (() => {
          const cx = dr.left + dr.width / 2;
          const cy = dr.top + dr.height / 2;
          return cx >= er.left - 2 && cx <= er.right + 2 && cy >= er.top - 2 && cy <= er.bottom + 2;
        })()
      ) {
        continue;
      }
      if (exceeds(dr)) return true;
    }
    return false;
  };

  for (const el of [scope, ...scope.querySelectorAll("*")]) {
    if (!(el instanceof Element) || SKIP_SPILL_TAGS.has(el.tagName)) continue;
    if (el.closest("svg") || !isVisible(el) || isSrOnly(el)) continue;
    if (el.matches(CANVAS_WORLD_LAYERS)) continue;
    const cs = getComputedStyle(el);
    if (
      cs.overflowX === "visible" &&
      el.clientWidth > 0 &&
      el.scrollWidth > el.clientWidth + 8 &&
      !el.querySelector(".react-flow__viewport") &&
      hasVisibleSpill(el, "x")
    ) {
      violations.push({
        kind: "overflow-spill",
        axis: "x",
        scroll: el.scrollWidth,
        client: el.clientWidth,
        ...describe(el),
      });
    }
    if (
      cs.overflowY === "visible" &&
      el.clientHeight > 0 &&
      el.scrollHeight > el.clientHeight + 8 &&
      !el.querySelector(".react-flow__viewport") &&
      hasVisibleSpill(el, "y")
    ) {
      violations.push({
        kind: "overflow-spill",
        axis: "y",
        scroll: el.scrollHeight,
        client: el.clientHeight,
        ...describe(el),
      });
    }
  }

  const checkedHardClip = new Set();
  for (const control of scope.querySelectorAll(HARD_CLIP_SELECTOR)) {
    if (!isVisible(control) || isSrOnly(control)) continue;
    for (const el of [control, ...control.querySelectorAll("*")]) {
      if (checkedHardClip.has(el)) continue;
      checkedHardClip.add(el);
      if (SKIP_SPILL_TAGS.has(el.tagName) || el.closest("svg")) continue;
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

  // 5. same-layer-collision
  const collisionEntries = scopeInteractives
    .map((el) => ({
      el,
      rect: getClippedRect(el, false),
      inCanvasWorld: Boolean(el.closest(".react-flow__viewport")),
    }))
    .filter((entry) => entry.rect.width > 0 && entry.rect.height > 0);
  for (let i = 0; i < collisionEntries.length; i += 1) {
    const a = collisionEntries[i];
    for (let j = i + 1; j < collisionEntries.length; j += 1) {
      const b = collisionEntries[j];
      if (a.el.contains(b.el) || b.el.contains(a.el)) continue;
      if (a.inCanvasWorld !== b.inCanvasWorld) continue;
      if (isAllowedOverlap(a.el, b.el)) continue;
      const lca = getLowestCommonAncestor(a.el, b.el);
      if (getRelativeStackZ(a.el, lca) !== getRelativeStackZ(b.el, lca)) continue;
      const ox = Math.min(a.rect.right, b.rect.right) - Math.max(a.rect.left, b.rect.left);
      const oy = Math.min(a.rect.bottom, b.rect.bottom) - Math.max(a.rect.top, b.rect.top);
      if (ox > 2 && oy > 2) {
        violations.push({
          kind: "same-layer-collision",
          overlapWidth: Math.round(ox * 10) / 10,
          overlapHeight: Math.round(oy * 10) / 10,
          a: describe(a.el),
          b: describe(b.el),
        });
      }
    }
  }

  // 非阻断诊断指标
  const visibleOrbCount = [...document.querySelectorAll(".viewer-stage-orb")].filter((el) => isVisible(el)).length;
  const visibleMenus = [...document.querySelectorAll('[role="menu"]')].filter((el) => isVisible(el));
  let topLevelMenuItemCount = 0;
  for (const menu of visibleMenus) {
    if (menu.parentElement?.closest('[role="menu"]')) continue;
    for (const item of menu.querySelectorAll('[role="menuitem"], [role="menuitemradio"], [role="menuitemcheckbox"]')) {
      if (item.closest('[role="menu"]') === menu && isVisible(item)) topLevelMenuItemCount += 1;
    }
  }

  return {
    scope: { kind: scopeInfo.kind, ...describe(scope) },
    viewport: { width: vw, height: vh },
    violations: violations.slice(0, 40),
    diagnostics: {
      visibleOrbCount,
      topLevelMenuItemCount,
    },
  };
}"""


def audit_physical_dom(
    automation: Automation,
    *,
    allow_overlap_pairs: Sequence[tuple[str, str]] | None = None,
) -> dict[str, Any]:
    """在当前浏览器页面运行物理 DOM 审计探针并返回结构化报告"""
    options: dict[str, Any] = {}
    if allow_overlap_pairs:
        options["allowOverlapPairs"] = [[a, b] for a, b in allow_overlap_pairs]
    script = f"return ({PHYSICAL_DOM_AUDIT_JS})({json.dumps(options)});"
    return automation.eval(script)


def assert_physical_dom_health(
    automation: Automation,
    label: str,
    *,
    allow_overlap_pairs: Sequence[tuple[str, str]] | None = None,
) -> dict[str, Any]:
    """执行物理 DOM 审计并在存在违例时抛出断言错误"""
    report = audit_physical_dom(
        automation,
        allow_overlap_pairs=allow_overlap_pairs,
    )
    violations = report.get("violations") or []
    if violations:
        raise AssertionError(
            f"physical DOM violations on {label}: {json.dumps(violations, ensure_ascii=False)}"
        )
    diagnostics = report.get("diagnostics") or {}
    orbs = diagnostics.get("visibleOrbCount", 0)
    items = diagnostics.get("topLevelMenuItemCount", 0)
    print(f"[dom-audit] {label}: orbs={orbs} menu_items={items}")
    return report
