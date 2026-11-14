export function isMissingNode(error: unknown): boolean {
  return error instanceof Error && error.message.startsWith("node: not found");
}
