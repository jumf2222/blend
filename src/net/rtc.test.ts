// Runs in Node, which has CompressionStream like browsers do (jsdom doesn't).
import { describe, expect, it } from "vitest";
import { decodeSignal, encodeSignal } from "./rtc";

describe("signal codes", () => {
  it("round-trip an offer, accept a link, and reject the wrong kind of code", async () => {
    const sdp = "v=0\r\no=- 1 2 IN IP4 127.0.0.1\r\ns=-\r\n".repeat(20);
    const code = await encodeSignal({ type: "offer", sdp });
    expect(code).toMatch(/^BLEND1z[A-Za-z0-9_-]+$/);
    expect(code.length).toBeLessThan(sdp.length);
    expect(await decodeSignal(`https://x.test/blend/#join=${code}`, "offer")).toEqual({ type: "offer", sdp });
    await expect(decodeSignal(code, "answer")).rejects.toThrow(/invite code/);
    await expect(decodeSignal(code.slice(0, 30), "offer")).rejects.toThrow(/incomplete or damaged/);
    await expect(decodeSignal("hello", "offer")).rejects.toThrow(/doesn't look like/);
  });
});
