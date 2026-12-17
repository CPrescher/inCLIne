import { describe, expect, it } from "vitest";
import { NdjsonParser } from "../src/cli/ndjson-parser";

describe("NdjsonParser", () => {
  it("parses multiple complete JSON lines in a single push", () => {
    const parser = new NdjsonParser();
    const results = parser.push(
      '{"type":"init","session_id":"s1"}\n{"type":"delta","text":"hello"}\n{"type":"result","ok":true}\n',
    );

    expect(results).toEqual([
      { ok: true, data: { type: "init", session_id: "s1" } },
      { ok: true, data: { type: "delta", text: "hello" } },
      { ok: true, data: { type: "result", ok: true } },
    ]);
    expect(parser.flush()).toEqual([]);
  });

  it("handles partial chunks split across arbitrary push boundaries", () => {
    const parser = new NdjsonParser();

    expect(parser.push('{"type":"del')).toEqual([]);
    expect(parser.push('ta","text":"hel')).toEqual([]);
    expect(parser.push('lo world"}\n{"type":')).toEqual([
      { ok: true, data: { type: "delta", text: "hello world" } },
    ]);
    expect(parser.push('"done","count":2}\n')).toEqual([
      { ok: true, data: { type: "done", count: 2 } },
    ]);
  });

  it("handles Windows CRLF line endings including split \\r and \\n", () => {
    const parser = new NdjsonParser();

    const first = parser.push('{"a":1}\r\n{"b":2}\r');
    expect(first).toEqual([{ ok: true, data: { a: 1 } }]);

    const second = parser.push('\n{"c":3}\r\n');
    expect(second).toEqual([
      { ok: true, data: { b: 2 } },
      { ok: true, data: { c: 3 } },
    ]);
  });

  it("ignores empty lines and whitespace-only lines", () => {
    const parser = new NdjsonParser();
    const results = parser.push('\n   \n\t\r\n{"k":"v"}\n\n   \t  \n');

    expect(results).toEqual([{ ok: true, data: { k: "v" } }]);
  });

  it("returns ok: false for non-JSON diagnostic noise without breaking subsequent JSON lines", () => {
    const parser = new NdjsonParser();
    const results = parser.push(
      'Warning: experimental flag enabled\n{"type":"init"}\n[debug] loading model...\n{"type":"delta","text":"hi"}\n',
    );

    expect(results).toEqual([
      { ok: false, line: "Warning: experimental flag enabled" },
      { ok: true, data: { type: "init" } },
      { ok: false, line: "[debug] loading model..." },
      { ok: true, data: { type: "delta", text: "hi" } },
    ]);
  });

  it("flushes trailing buffered valid JSON or non-JSON line without newline", () => {
    const parser = new NdjsonParser();
    expect(parser.push('{"type":"result","text":"final"}')).toEqual([]);
    expect(parser.flush()).toEqual([
      { ok: true, data: { type: "result", text: "final" } },
    ]);
    // Second flush is empty
    expect(parser.flush()).toEqual([]);

    // Non-JSON trailing line
    expect(parser.push("  trailing diagnostic  ")).toEqual([]);
    expect(parser.flush()).toEqual([{ ok: false, line: "trailing diagnostic" }]);
  });

  it("returns empty array when flushing whitespace-only buffer or pushing empty string", () => {
    const parser = new NdjsonParser();
    expect(parser.push("")).toEqual([]);
    expect(parser.push("   \t\r")).toEqual([]);
    expect(parser.flush()).toEqual([]);
  });

  it("resets buffered partial state cleanly", () => {
    const parser = new NdjsonParser();
    expect(parser.push('{"truncated":')).toEqual([]);
    parser.reset();

    expect(parser.flush()).toEqual([]);
    expect(parser.push('{"fresh":true}\n')).toEqual([
      { ok: true, data: { fresh: true } },
    ]);
  });
});
