import fs from "node:fs";
import path from "node:path";

const SCAN_DIRS = ["docs", "internal", "src", "scripts"];
const SKIP_DIRS = new Set(["node_modules", "build", "dist"]);
const mdFiles = [];

for (const entry of fs.readdirSync(".", { withFileTypes: true })) {
  if (entry.isFile() && entry.name.endsWith(".md")) {
    mdFiles.push(entry.name);
  }
}

function collectMarkdownFiles(dir) {
  if (!fs.existsSync(dir)) return;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name.startsWith(".") || SKIP_DIRS.has(entry.name)) continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) collectMarkdownFiles(full);
    else if (entry.isFile() && entry.name.endsWith(".md")) mdFiles.push(full);
  }
}

for (const dir of SCAN_DIRS) collectMarkdownFiles(dir);
mdFiles.sort();

const broken = [];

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
    const stripped = line.replace(/`[^`]*`/g, "");
    for (const match of stripped.matchAll(/\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g)) {
      const raw = match[1];
      if (!raw || /^(https?:|mailto:|#)/i.test(raw)) continue;
      const target = raw.split("#")[0];
      if (!target) continue;
      let decoded = target;
      try {
        decoded = decodeURIComponent(target);
      } catch {
        // Keep raw target when percent-encoding is malformed.
      }
      const resolved = path.resolve(path.dirname(doc), decoded);
      if (!fs.existsSync(resolved)) {
        broken.push(`${doc}:${idx + 1} -> ${raw}`);
      }
    }
  }
}

if (broken.length > 0) {
  process.stderr.write(`${broken.join("\n")}\n`);
  process.exit(1);
}
