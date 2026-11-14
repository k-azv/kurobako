import type { Node as FlowNode, NodeProps } from "@xyflow/react";
import type { MediaPreview, NodeReference } from "../../mygo";
import { AudioNode } from "./AudioNode";
import { ImageNode } from "./ImageNode";
import { TextNode } from "./TextNode";
import { VideoNode } from "./VideoNode";
import type { NodeKind } from "./nodeKinds";

export interface CanvasNodeData extends Record<string, unknown> {
  references: NodeReference[];
  currentAssetID: string;
  media: MediaPreview | null;
  revision: number;
  taskLocked?: boolean;
}

export type CanvasFlowNode = FlowNode<CanvasNodeData, NodeKind>;

export function CanvasFlowNodeView({ id, type, data }: NodeProps<CanvasFlowNode>) {
  switch (type) {
    case "text":
      return <TextNode id={id} data={data} />;
    case "image":
      return <ImageNode id={id} data={data} />;
    case "video":
      return <VideoNode id={id} data={data} />;
    case "audio":
      return <AudioNode id={id} data={data} />;
  }
}

export const canvasNodeTypes = {
  text: CanvasFlowNodeView,
  image: CanvasFlowNodeView,
  video: CanvasFlowNodeView,
  audio: CanvasFlowNodeView,
};
