export function toolResult(value: unknown) {
  return { content: [{ type: "text" as const, text: JSON.stringify(value) }] };
}

export function toolResultBytes(value: unknown): number {
  return Buffer.byteLength(JSON.stringify(toolResult(value)), "utf8");
}
