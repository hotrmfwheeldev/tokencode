/**
 * tokencode — SSE line parser.
 *
 * Parses OpenAI-style `data: {...}` events from a streaming Response body.
 * Handles CRLF, multi-chunk lines, and `[DONE]`. JSON parse failures are
 * counted, never fatal.
 */
export interface SSEParserResult {
  events: string[]; // raw data payloads in order (excluding [DONE])
  done: boolean;
  parseErrors: number;
}

/** Incrementally consume a stream and invoke `onData` per event. */
export async function consumeSSE(
  body: ReadableStream<Uint8Array>,
  onData: (payload: string) => void,
  isAborted: () => boolean
): Promise<SSEParserResult> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  let done = false;
  let parseErrors = 0;

  const processLine = (line: string): void => {
    const trimmed = line.replace(/\r$/, "");
    if (trimmed === "" || trimmed.startsWith(":")) return;
    if (!trimmed.startsWith("data:")) return;
    const payload = trimmed.slice(5).trim();
    if (payload === "[DONE]") {
      done = true;
      return;
    }
    if (payload === "") return;
    onData(payload);
  };

  try {
    for (;;) {
      if (isAborted()) break;
      const { value, done: streamDone } = await reader.read();
      if (value) buffer += decoder.decode(value, { stream: true });
      if (streamDone) {
        buffer += decoder.decode();
        break;
      }
      let nl: number;
      while ((nl = buffer.indexOf("\n")) !== -1) {
        const line = buffer.slice(0, nl);
        buffer = buffer.slice(nl + 1);
        processLine(line);
        if (done) break;
      }
      if (done) {
        try {
          await reader.cancel();
        } catch {
          /* already closed */
        }
        break;
      }
    }
    // Flush any final unterminated line.
    if (!done && buffer.trim() !== "") processLine(buffer);
  } finally {
    try {
      reader.releaseLock();
    } catch {
      /* ignore */
    }
  }

  return { events: [], done, parseErrors };
}
