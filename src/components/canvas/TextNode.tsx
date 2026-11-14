import { useContext, useEffect, useRef, useState } from "react";
import { Nodes, type NodeReference } from "../../mygo";
import { NodeFrame } from "./NodeFrame";
import { MarkdownPreview } from "./MarkdownPreview";
import { EditingTextContext, TextDocumentContext } from "./contexts";

export function TextNode({
  id,
  data,
}: {
  id: string;
  data: {
    revision?: number;
    references?: NodeReference[];
    textBody?: string;
  };
}) {
  const documents = useContext(TextDocumentContext);
  const editing = useContext(EditingTextContext);
  const holder = useRef<HTMLDivElement>(null);
  const [visible, setVisible] = useState(false);
  const [remoteBody, setRemoteBody] = useState("");
  const [readError, setReadError] = useState("");
  const stagedBody = documents.body(id);
  const documentRevision = documents.revision(id);
  const body = stagedBody ?? remoteBody;

  useEffect(() => {
    const observer = new IntersectionObserver(([entry]) => {
      setVisible(entry?.isIntersecting ?? false);
    });
    if (holder.current) observer.observe(holder.current);
    return () => observer.disconnect();
  }, []);

  useEffect(() => {
    if (!visible || stagedBody !== undefined) return;
    let active = true;
    void Nodes.getNode(id)
      .then((nodeRecord) => {
        if (active) {
          setRemoteBody(nodeRecord.text_body);
          setReadError("");
        }
      })
      .catch((cause) => {
        if (active) setReadError(errorMessage(cause));
      });
    return () => {
      active = false;
    };
  }, [data.revision, documentRevision, id, stagedBody, visible]);

  return (
    <NodeFrame
      nodeID={id}
      variant="text"
      references={data.references ?? []}
      layoutID={editing === id ? undefined : `text-node-${id}`}
      hidden={editing === id}
    >
      <div ref={holder} className="text-node-content">
        <MarkdownPreview source={body} />
        {readError ? (
          <p className="node-error" role="alert">
            {readError}
          </p>
        ) : null}
      </div>
    </NodeFrame>
  );
}

function errorMessage(error: unknown) {
  return error instanceof Error ? error.message : "读取正文失败";
}
