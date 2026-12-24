import { TextSelection } from "@tiptap/pm/state";
import { EditorView } from "@tiptap/pm/view";
import { act } from "react";
import { createStore } from "zustand/vanilla";
import { flushAllEntityWriters } from "@/api/useEntityWriter";
import { NodeNameContext, type NodeNameEditorStoreState } from "@/components/shared/NodeNameControl";
import { NodeConfiguration } from "@/features/configuration/NodeConfiguration";
import { SettingsModalProvider } from "@/features/settings/SettingsModalProvider";
import type { EvaluatedMode } from "@/mygo";
import { registerCleanup } from "../setup";

const emptyNameEditorStore = createStore<NodeNameEditorStoreState>(() => ({ editor: null }));

export const settle = () => act(async () => new Promise<void>((resolve) => setTimeout(resolve, 25)));

export function captureViews() {
  const views = new Set<EditorView>();
  const proto = EditorView.prototype as unknown as {
    updatePluginViews: (...args: unknown[]) => void;
  };
  const original = proto.updatePluginViews;
  proto.updatePluginViews = function (this: EditorView, ...args: unknown[]) {
    return (views.add(this), original.apply(this, args));
  };
  registerCleanup(() => {
    proto.updatePluginViews = original;
  });
  return views;
}

export function installMygo(call: (method: string, ...args: unknown[]) => Promise<unknown>) {
  const listeners = new Map<string, Set<(payload: unknown) => void>>();
  const globals = globalThis as Record<string, unknown>;
  const previous = globals.mygo;
  globals.mygo = {
    call,
    on: (name: string, listener: (payload: unknown) => void) => {
      const set = listeners.get(name) ?? new Set();
      set.add(listener);
      listeners.set(name, set);
      return () => set.delete(listener);
    },
  };
  registerCleanup(async () => {
    await act(async () => {
      await flushAllEntityWriters().catch(() => {});
    });
    await settle();
    if (previous === undefined) Reflect.deleteProperty(globals, "mygo");
    else globals.mygo = previous;
  });
  return {
    emit: (name: string, payload: unknown) => {
      for (const listener of listeners.get(name) ?? []) {
        listener(payload);
      }
    },
  };
}

function anchorFor(nodeID: string) {
  return {
    nodeID,
    type: "video" as const,
    x: 100,
    y: 100,
    width: 240,
    height: 160,
    right: 340,
    bottom: 260,
    centerX: 220,
    centerY: 180,
  };
}

export function imageAndTextMode(): EvaluatedMode {
  return {
    id: "omni-reference",
    roles: { reference: ["image", "text"] },
    role_meta: { reference: { fixed: false } },
    role_rules: {},
    limits: { image: 4 },
    max_total_media: 4,
  };
}

export function makeReadyAdmission(opts?: {
  imageAccepted?: boolean;
  videoAccepted?: boolean;
  textAccepted?: boolean;
  imageUsed?: number;
  imageLimit?: number;
}) {
  const imageAccepted = opts?.imageAccepted ?? true;
  const videoAccepted = opts?.videoAccepted ?? false;
  const textAccepted = opts?.textAccepted ?? true;
  const imageUsed = opts?.imageUsed ?? 0;
  const imageLimit = opts?.imageLimit ?? 4;
  return {
    ready: true,
    has_media_limit: true,
    media_limit: imageLimit,
    media_used: imageUsed,
    kinds: {
      image: {
        accepted: imageAccepted,
        has_limit: true,
        limit: imageLimit,
        used: imageUsed,
        role_available: imageAccepted && imageUsed < imageLimit,
        default_role: "reference",
      },
      video: {
        accepted: videoAccepted,
        has_limit: false,
        limit: 0,
        used: 0,
        role_available: videoAccepted,
        default_role: videoAccepted ? "reference" : "",
      },
      text: {
        accepted: textAccepted,
        has_limit: false,
        limit: 0,
        used: 0,
        role_available: textAccepted,
        default_role: textAccepted ? "reference" : "",
      },
    },
  };
}

export function mountMentionPanel(
  nodeID: string,
  extra?: {
    onPromptMentionNodeLinked?: (sourceNodeID: string, targetNodeID: string) => void;
    close?: () => void;
    nameFor?: (id: string) => string | undefined;
  },
) {
  return (
    <SettingsModalProvider>
      <NodeNameContext.Provider
        value={{
          editorStore: emptyNameEditorStore,
          nameFor: extra?.nameFor ?? (() => undefined),
          beginRename: () => {},
          closeRename: () => {},
          saveRename: async () => false,
        }}
      >
        <NodeConfiguration
          nodeID={nodeID}
          projectID="project-1"
          anchor={anchorFor(nodeID)}
          suspended={false}
          failureTask={null}
          enqueue={(work) => work()}
          close={extra?.close ?? (() => {})}
          closeCanvasLayer={() => {}}
          onPromptMentionNodeLinked={extra?.onPromptMentionNodeLinked}
        />
      </NodeNameContext.Provider>
    </SettingsModalProvider>
  );
}

export const insertAtEnd = (view: EditorView, text: string) =>
  act(async () => {
    const pos = view.state.doc.content.size - 1;
    const tr = view.state.tr.insertText(text, pos);
    tr.setSelection(TextSelection.create(tr.doc, tr.doc.content.size - 1));
    view.dispatch(tr);
  });

export const mentionItems = () =>
  Array.from(document.querySelectorAll<HTMLElement>('[data-testid="prompt-mention-item"]'));
