/** The older client threw plain text while its session feature cache changed. */
export function isUnsupportedAssistantSegments(error: unknown): boolean {
  return error instanceof Error && (
    ("code" in error && error.code === "unsupported_assistant_conversation_segments") ||
    error.message === "Update this host to view assistant conversation segments."
  );
}
