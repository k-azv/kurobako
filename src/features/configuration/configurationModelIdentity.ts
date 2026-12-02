import { type ModelCapabilities, type NodeDraft } from "@/mygo";

export function modelKey(model: ModelCapabilities): string {
  return `${model.provider_id}\u0000${model.id}`;
}

export function matchesDraftModel(draft: NodeDraft, providerID: string, modelID: string): boolean {
  return draft.provider_id === providerID && draft.model_id === modelID;
}
