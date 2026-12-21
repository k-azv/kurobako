import { useCallback, useContext, useEffect, useRef, useState } from "react";
import { api, formatApiError, type TaskSummary } from "@/api/client";
import {
  isTextStreamActive,
  textStreamDisplayText,
  textStreamReasoning,
  useTextTaskStream,
} from "@/api/textStream";
import { FileText } from "@/components/ui/icons";
import { activeMessages, useLocale } from "@/lib/i18n";
import { isMissingNode } from "@/lib/errorMessages";
import { cn } from "@/lib/utils";
import { NodeFrame } from "./NodeFrame";
import { MarkdownPreview } from "@/components/MarkdownPreview";
import { TextLengthHint } from "@/components/shared/TextLengthHint";
import { TextReasoningBar } from "@/components/shared/TextReasoningBar";
import { EditingTextContext, TextDocumentContext } from "@/features/canvas/contexts";

export function TextNode({
  id,
  data,
}: {
  id: string;
  data: {
    revision?: number;
    textBody?: string;
    name: string;
    currentAssetID?: string;
    taskLocked?: boolean;
    displayTask?: TaskSummary | null;
    latestTask?: TaskSummary | null;
  };
}): React.JSX.Element {
  const { messages } = useLocale();
  const documents = useContext(TextDocumentContext);
  const editing = useContext(EditingTextContext);
  const holder = useRef<HTMLDivElement>(null);
  const readRequest = useRef(0);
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
        setReadError("");
      })
      .catch((cause) => {
        if (readRequest.current !== request || isMissingNode(cause)) return;
        setReadError(errorMessage(cause));
      });
  }, [id]);

  useEffect(
    () => () => {
      readRequest.current += 1;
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

  return (
    <NodeFrame
      nodeID={id}
      name={data.name}
      variant="text"
      hidden={editing === id}
      taskLocked={data.taskLocked}
      displayTask={data.displayTask}
      afterCard={
        lengthFinishReason ? (
          <TextLengthHint finishReason={lengthFinishReason} className="mt-1.5 w-[224px]" />
        ) : undefined
      }
    >
      <div
        ref={holder}
        className={cn(
          "max-h-[188px] cursor-default overflow-hidden px-4",
          data.displayTask ? "pt-9 pb-4" : "pt-2.5 pb-4",
        )}
      >
        {data.displayTask ? null : (
          <div className="mb-2 flex items-center gap-1.5 border-b border-border-subtle pb-1.5 text-[11px] font-medium text-ink-muted">
            <FileText size={11} className="flex-none" aria-hidden="true" />
            <span>{messages.sharedMediaKindText()}</span>
          </div>
        )}
        {reasoning ? (
          <TextReasoningBar
            reasoning={reasoning}
            active={stream.status === "attached" && stream.phase === "streaming"}
            className="mb-2"
          />
        ) : null}
        <MarkdownPreview source={body} selectable={false} />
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
