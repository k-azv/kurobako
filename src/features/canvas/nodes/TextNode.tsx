import { useCallback, useContext, useEffect, useRef, useState } from "react";
import { api, formatApiError } from "@/api/client";
import type { TaskUnit } from "@/lib/taskState";
import {
  isTextStreamActive,
  textStreamDisplayText,
  textStreamReasoning,
  useTextTaskStream,
} from "@/api/textStream";
import { activeMessages } from "@/lib/i18n";
import { isMissingNode } from "@/lib/errorMessages";
import { cn } from "@/lib/utils";
import { NodeFrame } from "./NodeFrame";
import { MarkdownPreview } from "@/components/MarkdownPreview";
import { TextLengthHint } from "@/components/shared/TextLengthHint";
import { TextReasoningBar } from "@/components/shared/TextReasoningBar";
import { EditingTextContext, TextDocumentContext } from "@/features/canvas/contexts";
import { resolveNodeDisplaySize } from "@/features/canvas/nodeGeometry";

export function TextNode({
  id,
  data,
  selected = false,
}: {
  id: string;
  data: {
    layoutWidth?: number;
    layoutHeight?: number;
    revision?: number;
    textBody?: string;
    name: string;
    currentAssetID?: string;
    taskLocked?: boolean;
    displayTask?: TaskUnit | null;
    latestTask?: TaskUnit | null;
  };
  selected?: boolean;
}): React.JSX.Element {
  const documents = useContext(TextDocumentContext);
  const editing = useContext(EditingTextContext);
  const holder = useRef<HTMLDivElement>(null);
  const readRequest = useRef(0);
  const reportLoadedBodyRef = useRef(documents.reportLoadedBody);
  reportLoadedBodyRef.current = documents.reportLoadedBody;
  const [entered, setEntered] = useState(false);
  const [remoteBody, setRemoteBody] = useState("");
  const [readError, setReadError] = useState("");
  const stagedBody = documents.body(id);
  const documentRevision = documents.revision(id);

  const loadBody = useCallback(() => {
    const request = ++readRequest.current;
    void api.nodes
      .getNode(id)
      .then((nodeRecord) => {
        if (readRequest.current !== request) return;
        setRemoteBody(nodeRecord.text_body);
        reportLoadedBodyRef.current?.(id, nodeRecord.text_body);
        setReadError("");
      })
      .catch((cause) => {
        if (readRequest.current !== request) return;
        if (isMissingNode(cause)) {
          reportLoadedBodyRef.current?.(id, undefined);
          return;
        }
        setReadError(errorMessage(cause));
      });
  }, [id]);

  useEffect(
    () => () => {
      readRequest.current += 1;
      reportLoadedBodyRef.current?.(id, undefined);
    },
    [id],
  );

  useEffect(() => {
    if (entered) return;
    const observer = new IntersectionObserver(
      ([entry]) => {
        if (entry?.isIntersecting) {
          setEntered(true);
          observer.disconnect();
        }
      },
      { rootMargin: "300px" },
    );
    if (holder.current) observer.observe(holder.current);
    return () => observer.disconnect();
  }, [entered]);

  useEffect(() => {
    if (!entered || stagedBody !== undefined) return;
    loadBody();
    return () => {
      readRequest.current += 1;
    };
  }, [data.revision, documentRevision, entered, id, loadBody, stagedBody]);

  const activeTextTask =
    data.displayTask?.node_kind === "text" && data.displayTask.status === "running"
      ? data.displayTask
      : null;
  const stream = useTextTaskStream({
    taskID: activeTextTask?.id ?? null,
    onFallbackToDatabase: loadBody,
  });
  const streamingActive = isTextStreamActive(stream);
  const streamedText = streamingActive ? textStreamDisplayText(stream) : "";
  const streamedBody = streamedText.length > 0 ? streamedText : remoteBody;
  const body = stagedBody ?? streamedBody;
  const reasoning = textStreamReasoning(stream);
  const latestTaskMatchesCurrent =
    !data.latestTask?.output_asset_id ||
    data.currentAssetID === undefined ||
    data.currentAssetID === data.latestTask.output_asset_id;
  const lengthFinishReason =
    data.latestTask?.status === "succeeded" && latestTaskMatchesCurrent
      ? data.latestTask.finish_reason
      : "";

  const displaySize = resolveNodeDisplaySize({
    kind: "text",
    width: data.layoutWidth,
    height: data.layoutHeight,
  });

  return (
    <NodeFrame
      nodeID={id}
      name={data.name}
      variant="text"
      layoutWidth={data.layoutWidth}
      layoutHeight={data.layoutHeight}
      selected={selected}
      resizable
      hidden={editing === id}
      taskLocked={data.taskLocked}
      displayTask={data.displayTask}
      afterCard={
        lengthFinishReason ? (
          <TextLengthHint
            finishReason={lengthFinishReason}
            className="absolute top-full left-0 mt-1.5 w-full"
          />
        ) : undefined
      }
    >
      <div
        ref={holder}
        className={cn(
          "flex cursor-default flex-col overflow-hidden px-[18px]",
          displaySize.explicitHeight ? "h-full min-h-0" : "max-h-[188px]",
          data.displayTask ? "pt-9 pb-4" : "py-4",
        )}
      >
        {reasoning ? (
          <TextReasoningBar
            reasoning={reasoning}
            active={stream.status === "attached" && stream.phase === "streaming"}
            className="mb-2 flex-none"
          />
        ) : null}
        <MarkdownPreview source={body} selectable={false} clamp={!displaySize.explicitHeight} />
        {readError ? (
          <p
            className="m-0 border-t border-border-subtle px-3 py-2 text-[11.5px] text-status-failed"
            role="alert"
          >
            {readError}
          </p>
        ) : null}
      </div>
    </NodeFrame>
  );
}

function errorMessage(error: unknown): string {
  return formatApiError(error, "general", activeMessages().nodeCardReadTextFailed());
}
