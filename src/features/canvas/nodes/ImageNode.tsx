import { useEffect, useRef, useState } from "react";
import type { MediaPreview, TaskSummary } from "@/mygo";
import { NodeFrame } from "./NodeFrame";
import { EmptyMediaNode } from "./EmptyMediaNode";
import { VersionSelector } from "./VersionSelector";

export function ImageNode({
  id,
  data,
}: {
  id: string;
  data: {
    media?: MediaPreview | null;
    name: string;
    revision?: number;
    versionCount: number;
    selectedVersionID: string;
    taskLocked?: boolean;
    displayTask?: TaskSummary | null;
  };
}): React.JSX.Element {
  const media = data.media;
  return (
    <NodeFrame
      nodeID={id}
      name={data.name}
      variant="image"
      taskLocked={data.taskLocked}
      displayTask={data.displayTask}
    >
      {media ? <LazyImagePreview media={media} /> : <EmptyMediaNode kind="图片" />}
      <VersionSelector
        nodeID={id}
        kind="image"
        versionCount={data.versionCount}
        selectedVersionID={data.selectedVersionID}
        taskLocked={Boolean(data.taskLocked)}
      />
    </NodeFrame>
  );
}

function LazyImagePreview({ media }: { media: MediaPreview }) {
  const holder = useRef<HTMLDivElement>(null);
  const [visible, setVisible] = useState(false);

  useEffect(() => {
    const observer = new IntersectionObserver(([entry]) => {
      if (entry) setVisible(entry.isIntersecting);
    });
    if (holder.current) observer.observe(holder.current);
    return () => observer.disconnect();
  }, []);

  const ratio = media.width > 0 && media.height > 0 ? media.width / media.height : 16 / 9;
  return (
    <div
      ref={holder}
      className="image-preview"
      style={{ aspectRatio: ratio }}
      data-media-width={media.width}
      data-media-height={media.height}
      data-media-ratio={ratio}
    >
      {visible ? (
        <img src={media.media_url} alt={media.name || "图片内容"} draggable={false} />
      ) : (
        <span className="image-preview-placeholder">图片预览</span>
      )}
    </div>
  );
}
