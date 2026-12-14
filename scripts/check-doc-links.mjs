import fs from "node:fs";
import path from "node:path";

const SCAN_DIRS = ["docs", "internal", "src", "scripts", ".agents/skills"];
const SKIP_DIRS = new Set(["node_modules", "build", "dist"]);
const SKIP_ROOT_FILES = new Set(["HUMAN-NOTE.md", "TODO.md"]);

function safeDecode(raw) {
  try {
    return decodeURIComponent(raw);
  } catch {
    return raw;
  }
}

function slugifyHeading(heading) {
  return heading
    .trim()
    .toLowerCase()
    .replace(/[`*_~]/g, "")
    .replace(/[^\p{L}\p{N}\s-]/gu, "")
    .replace(/\s+/g, "-");
}

function collectAnchors(markdownText) {
  const anchors = new Set();
  const slugCounts = new Map();
  let inFence = false;
  for (const line of markdownText.split(/\r?\n/)) {
    if (/^\s*(`{3,}|~{3,})/.test(line)) {
      inFence = !inFence;
      continue;
    }
    if (inFence) continue;
    for (const htmlAnchor of line.matchAll(/<a\s+[^>]*id=["']([^"']+)["']/gi)) {
      anchors.add(htmlAnchor[1].toLowerCase());
    }
    const headingMatch = /^#{1,6}\s+(.+?)\s*#*\s*$/.exec(line);
    if (!headingMatch) continue;
    const base = slugifyHeading(headingMatch[1]);
    if (!base) continue;
    const count = slugCounts.get(base) ?? 0;
    slugCounts.set(base, count + 1);
    anchors.add(count === 0 ? base : `${base}-${count}`);
  }
  return anchors;
}

function inspectMarkdownLink(doc, lineNo, raw, readAnchors, failures) {
  if (!raw || /^(https?:|mailto:)/i.test(raw)) return;
  const hashIdx = raw.indexOf("#");
  const target = hashIdx >= 0 ? raw.slice(0, hashIdx) : raw;
  const rawAnchor = hashIdx >= 0 ? raw.slice(hashIdx + 1) : "";

  const decodedTarget = safeDecode(target);
  const resolved = decodedTarget
    ? path.resolve(path.dirname(doc), decodedTarget)
    : path.resolve(doc);
  if (!fs.existsSync(resolved)) {
    failures.push(`[broken-link] ${doc}:${lineNo} -> ${raw}`);
    return;
  }
  if (!rawAnchor) return;
  const targetAnchors = readAnchors(resolved);
  if (targetAnchors && !targetAnchors.has(safeDecode(rawAnchor).toLowerCase())) {
    failures.push(`[broken-anchor] ${doc}:${lineNo} -> ${raw}`);
  }
}

export function inspectMarkdownDocs(mdFiles) {
  const anchorCache = new Map();
  const readAnchors = (resolvedPath) => {
    const normalized = path.resolve(resolvedPath);
    if (anchorCache.has(normalized)) return anchorCache.get(normalized);
    let anchors = null;
    if (fs.existsSync(normalized) && fs.statSync(normalized).isFile() && normalized.endsWith(".md")) {
      anchors = collectAnchors(fs.readFileSync(normalized, "utf8"));
    }
    anchorCache.set(normalized, anchors);
    return anchors;
  };

  const failures = [];

  for (const doc of mdFiles) {
    const lines = fs.readFileSync(doc, "utf8").split(/\r?\n/);
    let inFence = false;
    for (let idx = 0; idx < lines.length; idx++) {
      const line = lines[idx];
      if (/^\s*(`{3,}|~{3,})/.test(line)) {
        inFence = !inFence;
        continue;
      }
      if (inFence) continue;

      if (line.trimEnd().endsWith("。")) {
        failures.push(`[no-trailing-period] ${doc}:${idx + 1} 全角文档段尾禁止添加句号 "。"`);
      }

      const stripped = line.replace(/`[^`]*`/g, "");
      for (const match of stripped.matchAll(/\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g)) {
        inspectMarkdownLink(doc, idx + 1, match[1], readAnchors, failures);
      }
    }
  }

  return failures;
}

function collectMarkdownFiles(dir, out) {
  if (!fs.existsSync(dir)) return;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name.startsWith(".") || SKIP_DIRS.has(entry.name)) continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) collectMarkdownFiles(full, out);
    else if (entry.isFile() && entry.name.endsWith(".md")) out.push(full);
  }
}

if (import.meta.main) {
  const mdFiles = [];
  for (const entry of fs.readdirSync(".", { withFileTypes: true })) {
    if (entry.isFile() && entry.name.endsWith(".md") && !SKIP_ROOT_FILES.has(entry.name)) {
      mdFiles.push(entry.name);
    }
  }
  for (const dir of SCAN_DIRS) collectMarkdownFiles(dir, mdFiles);
  mdFiles.sort();

  const failures = inspectMarkdownDocs(mdFiles);
  if (failures.length > 0) {
    process.stderr.write(`${failures.join("\n")}\n`);
    process.exit(1);
  }
}
