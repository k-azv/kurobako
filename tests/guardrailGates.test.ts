import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { formatShortcutHint } from "@/lib/formatters";

const require = createRequire(import.meta.url);
const { inspectStylesheet } = require("../scripts/check-style-gates.mjs") as {
  inspectStylesheet: (source: string, rawFile: string) => string[];
};
const { inspectArchSource } = require("../scripts/check-arch-gates.mjs") as {
  inspectArchSource: (source: string, rawFile: string) => string[];
};
const { inspectIpcUsage } = require("../scripts/check-ipc-usage.mjs") as {
  inspectIpcUsage: (input: {
    mygoSource: string;
    clientSource: string;
    files: { file: string; source: string }[];
  }) => string[];
};

const ROOT = join(import.meta.dir, "..");

describe("A2-1 CSS duplicate-selector and file-size gates", () => {
  test("rejects conflicting standalone and non-adjacent duplicate selectors", () => {
    const adjacentSingle = `
      .panel-btn { color: var(--ink-primary); }
      .panel-btn { color: var(--ink-secondary); }
    `;
    expect(inspectStylesheet(adjacentSingle, "src/styles/editors.css")).toEqual([
      expect.stringContaining("[no-duplicate-selector]"),
    ]);

    const separatedSingle = `
      .image-editor-top-toolbar { gap: 4px; }
      .other-rule { display: flex; }
      .image-editor-top-toolbar { gap: 8px; }
    `;
    expect(inspectStylesheet(separatedSingle, "src/styles/editors.css")).toEqual([
      expect.stringContaining("[no-duplicate-selector]"),
    ]);

    const groupWithUnrelatedGap = `
      .a, .b { color: var(--ink-primary); }
      .unrelated { display: block; }
      .b { color: var(--ink-secondary); }
    `;
    expect(inspectStylesheet(groupWithUnrelatedGap, "src/styles/canvas.css")).toEqual([
      expect.stringContaining("[no-duplicate-selector]"),
    ]);
  });

  test("allows grouped specializations, identical values, and distinct scopes", () => {
    const immediateGroupSpec = `
      .a, .b { color: var(--ink-primary); }
      .b { color: var(--ink-secondary); }
    `;
    expect(inspectStylesheet(immediateGroupSpec, "src/styles/canvas.css")).toEqual([]);

    const siblingMemberGroupSpec = `
      .node-action-bar-trigger, .node-action-bar-icon-btn { color: var(--ink-primary); }
      .node-action-bar-trigger { padding: 0 9px; }
      .node-action-bar-icon-btn { color: var(--ink-secondary); }
    `;
    expect(inspectStylesheet(siblingMemberGroupSpec, "src/styles/canvas.css")).toEqual([]);

    const sameValueAndScopes = `
      .chip { display: flex; }
      .chip { display: flex; }
      @media (min-width: 760px) {
        .chip { display: grid; }
      }
      @keyframes fade-a {
        from { opacity: 0; }
        to { opacity: 1; }
      }
      @keyframes fade-b {
        from { transform: translateY(4px); }
        to { transform: translateY(0); }
      }
    `;
    expect(inspectStylesheet(sameValueAndScopes, "src/styles/nodes.css")).toEqual([]);
  });

  test("emits non-blocking css-file-size warning when a stylesheet exceeds 1200 lines", () => {
    const tempDir = mkdtempSync(join(tmpdir(), "kurobako-css-size-"));
    try {
      const largeCss = join(tempDir, "large.css");
      const content = Array.from({ length: 1201 }, (_unused, idx) => `.r-${idx} { opacity: 1; }`).join("\n");
      writeFileSync(largeCss, `${content}\n`);
      const result = spawnSync("bun", [join(ROOT, "scripts", "check-style-gates.mjs"), largeCss], {
        cwd: ROOT,
        encoding: "utf8",
      });
      expect(result.status).toBe(0);
      expect(result.stderr).toContain("[warn:css-file-size]");
      expect(result.stderr).toContain("1201 行");
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });
});

describe("A2-2 frontend AST gates and shortcut formatter", () => {
  test("formatShortcutHint formats label and shortcut consistently", () => {
    expect(formatShortcutHint("Undo", "Ctrl+Z")).toBe("Undo (Ctrl+Z)");
  });

  test("editor-no-direct-dialog blocks dialog imports and re-exports only inside *-editor features", () => {
    expect(
      inspectArchSource(
        `import { Dialog } from "@/components/ui/dialog";\nexport const X = Dialog;`,
        "src/features/video-editor/CustomModal.tsx",
      ),
    ).toEqual([expect.stringContaining("[editor-no-direct-dialog]")]);

    expect(
      inspectArchSource(
        `export { Dialog } from "../../components/ui/dialog";`,
        "src/features/image-editor/CustomModal.tsx",
      ),
    ).toEqual([expect.stringContaining("[editor-no-direct-dialog]")]);

    expect(
      inspectArchSource(
        `import { ConfirmDialog } from "@/components/shared/ConfirmDialog";\nexport const X = ConfirmDialog;`,
        "src/features/video-editor/CustomModal.tsx",
      ),
    ).toEqual([]);

    expect(
      inspectArchSource(
        `import { Dialog } from "@/components/ui/dialog";\nexport const X = Dialog;`,
        "src/features/projects/DeleteProjectDialog.tsx",
      ),
    ).toEqual([]);
  });

  test("no-handwritten-composite-role catches static and variable-bound tablist/radiogroup roles", () => {
    expect(
      inspectArchSource(
        `export const Tabs = () => <div role="tablist" />;`,
        "src/features/settings/CustomTabs.tsx",
      ),
    ).toEqual([expect.stringContaining("[no-handwritten-composite-role]")]);

    expect(
      inspectArchSource(
        `const groupRole = "radiogroup";\nexport const Group = () => <div role={groupRole} />;`,
        "src/features/settings/CustomGroup.tsx",
      ),
    ).toEqual([expect.stringContaining("[no-handwritten-composite-role]")]);

    expect(
      inspectArchSource(
        `export const Group = () => <div role="group" />;`,
        "src/features/settings/CustomGroup.tsx",
      ),
    ).toEqual([]);

    expect(
      inspectArchSource(
        `export const Tabs = () => <div role="tablist" />;`,
        "src/components/ui/tabs.tsx",
      ),
    ).toEqual([]);
  });

  test("no-hardcoded-shortcut-copy catches modifier and named keys without blocking formatShortcutHint or single letters", () => {
    const badCases = [
      `export const A = () => <button title="Undo (Ctrl+Z)" />;`,
      `export const A = () => <button title="Undo (Ctrl + Z)" />;`,
      `export const A = () => <button aria-label="Undo (Ctrl/Cmd+Z)" />;`,
      `export const A = () => <button title="Undo (⌘Z)" />;`,
      `export const A = () => <button title="Alt action (⌥)" />;`,
      `export const A = () => <button title="New line (⇧)" />;`,
      `export const A = ({ msg }: { msg: string }) => <span label={\`\${msg} (Shift+Enter)\`} />;`,
      `export const A = () => <button aria-label="Nudge (Alt+ArrowLeft)" />;`,
      `export const A = ({ msg }: { msg: string }) => <span label={\`\${msg} (Space)\`} />;`,
      `export const A = ({ msg }: { msg: string }) => <span label={\`\${msg} (Home)\`} />;`,
      `export const A = ({ msg }: { msg: string }) => <span label={\`\${msg} (Delete)\`} />;`,
      `const tip = "Undo (Ctrl+Z)";\nexport const A = () => <button title={tip} />;`,
    ];
    for (const source of badCases) {
      expect(inspectArchSource(source, "src/features/video-editor/Test.tsx")).toEqual([
        expect.stringContaining("[no-hardcoded-shortcut-copy]"),
      ]);
    }

    const goodCases = [
      `import { formatShortcutHint } from "@/lib/formatters";\nexport const A = () => <span label={formatShortcutHint("Undo", "Ctrl+Z")} />;`,
      `export const A = ({ msg }: { msg: string }) => <span label={\`\${msg} (I)\`} />;`,
      `export const A = ({ msg }: { msg: string }) => <span label={\`\${msg} (O)\`} />;`,
      `export const A = ({ msg }: { msg: string }) => <span label={\`\${msg} (N)\`} />;`,
      `export const A = ({ messages }: { messages: { undo: () => string } }) => <button title={messages.undo()} />;`,
    ];
    for (const source of goodCases) {
      expect(inspectArchSource(source, "src/features/video-editor/Test.tsx")).toEqual([]);
    }
  });

  test("no-local-timecode-formatter blocks hand-rolled math formatters and allows thin wrappers and parsers", () => {
    const handRolledDecl = `
      export function formatCustomTimecode(ms: number): string {
        const totalSec = Math.floor(ms / 1000);
        const mins = Math.floor(totalSec / 60);
        const secs = totalSec % 60;
        return \`\${String(mins).padStart(2, "0")}:\${String(secs).padStart(2, "0")}\`;
      }
    `;
    expect(inspectArchSource(handRolledDecl, "src/features/video-editor/helper.ts")).toEqual([
      expect.stringContaining("[no-local-timecode-formatter]"),
    ]);

    const handRolledArrow = `
      export const buildTimeLabel = (sec: number) =>
        String(Math.floor(sec / 60)).padStart(2, "0") + ":" + String(sec % 60).padStart(2, "0");
    `;
    expect(inspectArchSource(handRolledArrow, "src/features/audio-editor/helper.ts")).toEqual([
      expect.stringContaining("[no-local-timecode-formatter]"),
    ]);

    const arbitrarilyNamedClock = `
      export function elapsedLabel(ms: number): string {
        const total = Math.floor(ms / 1000);
        const mins = String(Math.floor(total / 60)).padStart(2, "0");
        const secs = String(total % 60).padStart(2, "0");
        return \`\${mins}:\${secs}\`;
      }
    `;
    expect(inspectArchSource(arbitrarilyNamedClock, "src/features/video-editor/helper.ts")).toEqual([
      expect.stringContaining("[no-local-timecode-formatter]"),
    ]);

    const sliceZeroPadAndContainers = [
      `export const clock = (s: number) => Math.floor(s / 60) + ":" + ("0" + (s % 60)).slice(-2);`,
      `export const clockObj = { format(ms: number) { return Math.floor(ms / 60000) + ":" + String(Math.floor(ms / 1000) % 60).slice(-2); } };`,
      `class Clock { format(ms: number) { return Math.floor(ms / 60000) + ":" + ("0" + (Math.floor(ms / 1000) % 60)).slice(-2); } }\nexport const c = Clock;`,
      `export default (s: number) => Math.floor(s / 60) + ":" + ("0" + (s % 60)).slice(-2);`,
    ];
    for (const source of sliceZeroPadAndContainers) {
      expect(inspectArchSource(source, "src/features/video-editor/helper.ts")).toEqual([
        expect.stringContaining("[no-local-timecode-formatter]"),
      ]);
    }

    const unrelatedSlice = `
      export function lastTwoMinutes(items: number[], sec: number): number[] {
        const tag = \`\${Math.floor(sec / 60)}:m\`;
        return tag ? items.slice(-2) : [];
      }
    `;
    expect(inspectArchSource(unrelatedSlice, "src/features/video-editor/helper.ts")).toEqual([]);

    const thinWrapper = `
      import { formatFrameTimestampMillis } from "@/lib/formatters";
      export function formatTrimTimecode(ms: number): string {
        return formatFrameTimestampMillis(ms);
      }
    `;
    expect(inspectArchSource(thinWrapper, "src/features/video-editor/videoTrimModel.ts")).toEqual(
      [],
    );

    const parser = `
      export function parseTrimTimecode(raw: string): number | null {
        const parts = raw.split(":");
        return parts.length === 2 ? (Number(parts[0]) * 60 + Number(parts[1])) * 1000 : null;
      }
    `;
    expect(inspectArchSource(parser, "src/features/video-editor/videoTrimModel.ts")).toEqual([]);

    expect(inspectArchSource(handRolledDecl, "src/lib/formatters.ts")).toEqual([]);
  });
});

describe("A2-5 Python E2E AST and hygiene gates", () => {
  test("check-python-e2e-ast catches missing imports, undefined symbols, and syntax errors", () => {
    const tempDir = mkdtempSync(join(tmpdir(), "kurobako-py-ast-"));
    try {
      const missingImport = join(tempDir, "missing_import.py");
      writeFileSync(
        missingImport,
        `def wait_tick():\n    time.sleep(0.1)\n    return VIS_FOCUSED\n`,
      );
      const undefResult = spawnSync(
        "python3",
        [join(ROOT, "scripts", "check-python-e2e-ast.py"), missingImport],
        {
          cwd: ROOT,
          encoding: "utf8",
        },
      );
      expect(undefResult.status).toBe(1);
      expect(undefResult.stderr).toContain("missing_import.py:2");
      expect(undefResult.stderr).toContain("'time'");
      expect(undefResult.stderr).toContain("missing_import.py:3");
      expect(undefResult.stderr).toContain("'VIS_FOCUSED'");

      const badSyntax = join(tempDir, "bad_syntax.py");
      writeFileSync(badSyntax, `def broken(:\n    pass\n`);
      const syntaxResult = spawnSync(
        "python3",
        [join(ROOT, "scripts", "check-python-e2e-ast.py"), badSyntax],
        {
          cwd: ROOT,
          encoding: "utf8",
        },
      );
      expect(syntaxResult.status).toBe(1);
      expect(syntaxResult.stderr).toContain("[e2e-py-syntax]");
      expect(syntaxResult.stderr).toContain("bad_syntax.py:1");

      const valid = join(tempDir, "valid.py");
      writeFileSync(
        valid,
        [
          "from __future__ import annotations",
          "import math",
          "GLOBAL_VAL = 1",
          "def helper(items: list[ForwardRef]) -> bool:",
          "    global GLOBAL_VAL",
          "    try:",
          "        pairs = [(a, b) for a in items for b in (a,) if (seen := math.floor(a)) >= 0]",
          "    except ValueError as err:",
          "        return bool(err)",
          "    fn = lambda x: (y := x + GLOBAL_VAL) > 0 and y > seen",
          "    return bool(pairs) and fn(1)",
        ].join("\n"),
      );
      const validResult = spawnSync(
        "python3",
        [join(ROOT, "scripts", "check-python-e2e-ast.py"), valid],
        {
          cwd: ROOT,
          encoding: "utf8",
        },
      );
      expect(validResult.status).toBe(0);

      const starImport = join(tempDir, "star_import.py");
      writeFileSync(starImport, "from math import *\nVALUE = sin(1)\n");
      const starResult = spawnSync(
        "python3",
        [join(ROOT, "scripts", "check-python-e2e-ast.py"), starImport],
        {
          cwd: ROOT,
          encoding: "utf8",
        },
      );
      expect(starResult.status).toBe(0);

      const starWithSyntaxError = join(tempDir, "star_syntax.py");
      writeFileSync(starWithSyntaxError, "from math import *\nreturn 1\n");
      const starSyntaxResult = spawnSync(
        "python3",
        [join(ROOT, "scripts", "check-python-e2e-ast.py"), starWithSyntaxError],
        {
          cwd: ROOT,
          encoding: "utf8",
        },
      );
      expect(starSyntaxResult.status).toBe(1);
      expect(starSyntaxResult.stderr).toContain("[e2e-py-syntax]");

      const starNested = join(tempDir, "star_nested.py");
      writeFileSync(
        starNested,
        "from math import *\nVALUE = sin(1)\ndef inner():\n    return sin(1)\nclass Box:\n    def get(self):\n        return cos(1)\n",
      );
      const starNestedResult = spawnSync(
        "python3",
        [join(ROOT, "scripts", "check-python-e2e-ast.py"), starNested],
        {
          cwd: ROOT,
          encoding: "utf8",
        },
      );
      expect(starNestedResult.status).toBe(0);
      expect(starNestedResult.stderr).toBe("");

      const compileErrors: readonly [string, string][] = [
        ["top_return.py", "return 1\n"],
        ["bad_nonlocal.py", "def f():\n    nonlocal missing\n"],
      ];
      for (const [name, code] of compileErrors) {
        const file = join(tempDir, name);
        writeFileSync(file, code);
        const res = spawnSync("python3", [join(ROOT, "scripts", "check-python-e2e-ast.py"), file], {
          cwd: ROOT,
          encoding: "utf8",
        });
        expect(res.status).toBe(1);
        expect(res.stderr).toContain("[e2e-py-syntax]");
      }

      const augAssignMod = join(tempDir, "aug_mod.py");
      writeFileSync(augAssignMod, "counter += 1\n");
      const augModRes = spawnSync(
        "python3",
        [join(ROOT, "scripts", "check-python-e2e-ast.py"), augAssignMod],
        { cwd: ROOT, encoding: "utf8" },
      );
      expect(augModRes.status).toBe(1);
      expect(augModRes.stderr).toContain("'counter'");

      const augAssignUnbound = join(tempDir, "aug_unbound.py");
      writeFileSync(augAssignUnbound, "counter = 0\ndef f():\n    counter += 1\n");
      const augUnboundRes = spawnSync(
        "python3",
        [join(ROOT, "scripts", "check-python-e2e-ast.py"), augAssignUnbound],
        { cwd: ROOT, encoding: "utf8" },
      );
      expect(augUnboundRes.status).toBe(1);
      expect(augUnboundRes.stderr).toContain("unbound local 'counter'");

      const lambdaDefaultWalrus = join(tempDir, "lambda_walrus.py");
      writeFileSync(
        lambdaDefaultWalrus,
        "def f():\n    fn = lambda x=(y := 1): y\n    return y + fn()\n",
      );
      const lambdaRes = spawnSync(
        "python3",
        [join(ROOT, "scripts", "check-python-e2e-ast.py"), lambdaDefaultWalrus],
        { cwd: ROOT, encoding: "utf8" },
      );
      expect(lambdaRes.status).toBe(0);
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  test("check-test-hygiene passes across scripts/e2e/**/*.py with exact infra exemptions", () => {
    const result = spawnSync("bun", [join(ROOT, "scripts", "check-test-hygiene.mjs")], {
      cwd: ROOT,
      encoding: "utf8",
    });
    expect(result.stderr).toBe("");
    expect(result.status).toBe(0);
  });

  test("check-ipc-usage requires every bound IPC method to have a static src/ caller", () => {
    const mygoSource = `
      import { call, event } from "mygo-runtime";
      export const Nodes = {
        getNode(id: string) { return call("Nodes.GetNode", id); },
        deadMethod() { return call("Nodes.DeadMethod"); },
      } as const;
      export const Assets = {
        imageUploadURL(origin: string) { return call("Assets.ImageUploadURL", origin); },
      } as const;
      export const events = {
        resourceChanged: event("resourceChanged"),
      } as const;
    `;
    const clientSource = `
      import { Assets, Nodes } from "@/mygo";
      export const api = { assets: Assets, nodes: Nodes } as const;
      export async function uploadUrl() { return Assets.imageUploadURL("http://localhost"); }
    `;

    expect(
      inspectIpcUsage({
        mygoSource,
        clientSource,
        files: [
          { file: "src/api/client.ts", source: clientSource },
          {
            file: "src/features/canvas/useNode.ts",
            source: `
              import { api } from "@/api/client";
              export const load = (id: string) => api.nodes.getNode(id);
            `,
          },
        ],
      }),
    ).toEqual([expect.stringContaining("[unused-ipc] Nodes.DeadMethod")]);

    expect(
      inspectIpcUsage({
        mygoSource,
        clientSource,
        files: [
          { file: "src/api/client.ts", source: clientSource },
          {
            file: "src/features/canvas/useNode.ts",
            source: `
              import { api } from "@/api/client";
              export const load = (id: string) => {
                const { deadMethod } = api.nodes;
                return [api.nodes.getNode(id), deadMethod()];
              };
            `,
          },
        ],
      }),
    ).toEqual([]);

    expect(
      inspectIpcUsage({
        mygoSource,
        clientSource,
        files: [
          { file: "src/api/client.ts", source: clientSource },
          {
            file: "src/features/canvas/useNode.ts",
            source: `
              import { api } from "@/api/client";
              export const dyn = (k: "getNode") => api.nodes[k]("1");
            `,
          },
        ],
      }),
    ).toEqual(expect.arrayContaining([expect.stringContaining("[dynamic-ipc-access]")]));

    expect(
      inspectIpcUsage({
        mygoSource,
        clientSource,
        files: [
          { file: "src/api/client.ts", source: clientSource },
          {
            file: "src/features/canvas/useNode.ts",
            source: `
              import { api } from "@/api/client";
              export function first() {
                const svc = api.nodes;
                return svc.getNode("1");
              }
              export function second(svc: { deadMethod: () => void }) {
                return svc.deadMethod();
              }
              export function third(other: { deadMethod: () => void }) {
                const svc = other;
                return svc.deadMethod();
              }
            `,
          },
        ],
      }),
    ).toEqual([expect.stringContaining("[unused-ipc] Nodes.DeadMethod")]);

    expect(
      inspectIpcUsage({
        mygoSource,
        clientSource,
        files: [
          { file: "src/api/client.ts", source: clientSource },
          {
            file: "src/features/canvas/useNode.ts",
            source: `
              import { api } from "@/api/client";
              export function dynDestructure(action: "getNode") {
                const { [action]: fn } = api.nodes;
                return [fn, api.nodes.getNode("1"), api.nodes.deadMethod()];
              }
            `,
          },
        ],
      }),
    ).toEqual([expect.stringContaining("[dynamic-ipc-access]")]);
  });
});
