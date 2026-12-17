export type NdjsonParseResult =
  | { ok: true; data: unknown }
  | { ok: false; line: string };

/**
 * Incremental NDJSON / JSONL parser safe for arbitrary chunk boundaries from stdout streams.
 */
export class NdjsonParser {
  private buffer = "";

  push(chunk: string): NdjsonParseResult[] {
    if (!chunk) {
      return [];
    }

    this.buffer += chunk;
    const results: NdjsonParseResult[] = [];

    let newlineIndex = this.buffer.indexOf("\n");
    while (newlineIndex !== -1) {
      const rawLine = this.buffer.slice(0, newlineIndex);
      this.buffer = this.buffer.slice(newlineIndex + 1);

      const parsed = this.parseLine(rawLine);
      if (parsed) {
        results.push(parsed);
      }

      newlineIndex = this.buffer.indexOf("\n");
    }

    return results;
  }

  flush(): NdjsonParseResult[] {
    if (!this.buffer) {
      return [];
    }

    const remaining = this.buffer;
    this.buffer = "";

    const parsed = this.parseLine(remaining);
    return parsed ? [parsed] : [];
  }

  reset(): void {
    this.buffer = "";
  }

  private parseLine(rawLine: string): NdjsonParseResult | null {
    const trimmed = rawLine.replace(/\r$/, "").trim();
    if (!trimmed) {
      return null;
    }

    try {
      const data: unknown = JSON.parse(trimmed);
      return { ok: true, data };
    } catch {
      return { ok: false, line: trimmed };
    }
  }
}
