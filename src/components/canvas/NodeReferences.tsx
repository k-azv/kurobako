import { useContext, useEffect, useRef, useState } from "react";
import { Trash2 } from "../ui/icons";
import type { NodeReference } from "../../mygo";
import {
  ReferenceContext,
  ReferenceSummaryContext,
  ReferenceSummaryRevisionContext,
} from "./contexts";

const typeLabels: Record<string, string> = {
  text: "文本",
  image: "图片",
  video: "视频",
  audio: "音频",
};

function ReferenceInput({ reference, target }: { reference: NodeReference; target: string }) {
  const removeReference = useContext(ReferenceContext);
  const loadSummary = useContext(ReferenceSummaryContext);
  const summaryRevision = useContext(ReferenceSummaryRevisionContext);
  const element = useRef<HTMLLIElement>(null);
  const [summary, setSummary] = useState(reference.current_asset_id || "待设置内容");

  useEffect(() => {
    const sourceID = reference.source_node_id;
    if (reference.source_type !== "text") {
      setSummary(reference.media?.name || reference.current_asset_id || "待设置内容");
      return;
    }
    let active = true;
    const observer = new IntersectionObserver((entries) => {
      if (!entries.some((entry) => entry.isIntersecting)) return;
      observer.disconnect();
      void loadSummary(sourceID, reference.current_asset_id)
        .then((value) => {
          if (active) setSummary(value);
        })
        .catch(() => {
          if (active) setSummary(reference.current_asset_id || "待设置内容");
        });
    });
    if (element.current) observer.observe(element.current);
    return () => {
      active = false;
      observer.disconnect();
    };
  }, [
    loadSummary,
    reference.current_asset_id,
    reference.media?.name,
    reference.source_node_id,
    reference.source_type,
    summaryRevision,
  ]);

  return (
    <li ref={element} data-reference-source={reference.source_node_id}>
      {reference.media?.mime_type.startsWith("image/") ? (
        <img
          className="reference-thumbnail"
          src={reference.media.media_url}
          alt=""
          loading="lazy"
          data-reference-media
        />
      ) : null}
      <span>
        {typeLabels[reference.source_type] ?? reference.source_type} ·{" "}
        {reference.media?.name || summary}
      </span>
      <button
        className="nodrag"
        type="button"
        aria-label="移除引用"
        onClick={() => removeReference(reference.source_node_id, target)}
      >
        <Trash2 size={13} />
      </button>
    </li>
  );
}

export function NodeReferences({
  nodeID,
  references,
}: {
  nodeID: string;
  references: NodeReference[];
}) {
  if (!references.length) return null;
  return (
    <ul className="node-references nodrag" aria-label="当前输入参考">
      {references.map((reference) => (
        <ReferenceInput
          key={reference.source_node_id}
          reference={reference}
          target={nodeID}
        />
      ))}
    </ul>
  );
}
