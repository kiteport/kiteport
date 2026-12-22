/** Small Server-Sent Events parser for the watch feed and the per-session event stream. */

export interface SseFrame {
  readonly event: string | undefined;
  readonly data: string;
  readonly id: string | undefined;
}

/** Parses a text/event-stream body into frames. Comment lines (`:keepalive`) yield nothing. */
export async function* parseSse(
  body: ReadableStream<Uint8Array> | NodeJS.ReadableStream,
  signal?: AbortSignal,
): AsyncGenerator<SseFrame, void, void> {
  const decoder = new TextDecoder();
  let buffer = "";
  let event: string | undefined;
  let dataLines: string[] = [];
  let id: string | undefined;

  const iterable = body as AsyncIterable<Uint8Array>;
  for await (const chunk of iterable) {
    if (signal?.aborted === true) return;
    buffer += decoder.decode(chunk, { stream: true });
    let newline = buffer.indexOf("\n");
    while (newline !== -1) {
      const rawLine = buffer.slice(0, newline);
      buffer = buffer.slice(newline + 1);
      const line = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;
      if (line === "") {
        if (dataLines.length > 0 || event !== undefined) {
          yield {
            event,
            data: dataLines.join("\n"),
            id,
          };
        }
        event = undefined;
        dataLines = [];
        id = undefined;
      } else if (line.startsWith(":")) {
        // comment / keepalive
      } else {
        const colon = line.indexOf(":");
        const field = colon === -1 ? line : line.slice(0, colon);
        let value = colon === -1 ? "" : line.slice(colon + 1);
        if (value.startsWith(" ")) value = value.slice(1);
        if (field === "event") event = value;
        else if (field === "data") dataLines.push(value);
        else if (field === "id") id = value;
      }
      newline = buffer.indexOf("\n");
    }
  }
  const tail = buffer.trim();
  if (tail.length > 0) {
    // A final frame without a trailing blank line.
    if (tail.startsWith("data:")) dataLines.push(tail.slice(5).trimStart());
    if (dataLines.length > 0) yield { event, data: dataLines.join("\n"), id };
  }
}
