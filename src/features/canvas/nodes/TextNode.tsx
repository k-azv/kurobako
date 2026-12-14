import { useContext, useEffect, useRef, useState } from "react";
import { api, formatApiError, type TaskSummary } from "@/api/client";
import { activeMessages } from "@/lib/i18n";
import { isMissingNode } from "@/lib/errorMessages";
import { NodeFrame } from "./NodeFrame";
import { MarkdownPreview } from "@/components/MarkdownPreview";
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
    taskLocked?: boolean;
    displayTask?: TaskSummary | null;
  };
}): React.JSX.Element {
  const documents = useContext(TextDocumentContext);
  const editing = useContext(EditingTextContext);
  const holder = useRef<HTMLDivElement>(null);
  const [entered, setEntered] = useState(false);
  const [remoteBody, setRemoteBody] = useState("");
  const [readError, setReadError] = useState("");
  const stagedBody = documents.body(id);
  const documentRevision = documents.revision(id);
  const body = stagedBody ?? remoteBody;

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
    let active = true;
    void api.nodes
      .getNode(id)
      .then((nodeRecord) => {
        if (active) {
          setRemoteBody(nodeRecord.text_body);
          setReadError("");
        }
      })
      .catch((cause) => {
        if (active && !isMissingNode(cause)) {
          setReadError(errorMessage(cause));
        }
      });
    return () => {
      active = false;
    };
  }, [data.revision, documentRevision, entered, id, stagedBody]);

  return (
    <NodeFrame
      nodeID={id}
      name={data.name}
      variant="text"
      hidden={editing === id}
      taskLocked={data.taskLocked}
      displayTask={data.displayTask}
    >
      <div ref={holder} className="max-h-[188px] cursor-default overflow-hidden px-[18px] py-4">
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
