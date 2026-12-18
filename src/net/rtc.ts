// Peer-to-peer connection with manual signalling: no game server.
//
// The host makes an offer and the guest an answer. Each is turned into a short
// text code (compressed SDP with all ICE candidates included) that the players
// pass to each other however they like: a chat message, a link, read aloud.
// Once both sides have the other's code, WebRTC connects them directly.

/**
 * A public STUN server only tells each browser its own public address so the two
 * can find each other across the internet. It never sees or relays game data.
 * Without it, players could only connect on the same local network.
 */
const ICE_SERVERS: RTCIceServer[] = [{ urls: ["stun:stun.l.google.com:19302", "stun:stun1.l.google.com:19302"] }];
/** Stop waiting for more ICE candidates after this long and use what we have. */
const GATHER_TIMEOUT_MS = 4000;
/** After the first public-address candidate, wait this long for any others. */
const STRAGGLER_MS = 600;

/** What a session needs from a connection, so it can be tested without WebRTC. */
export interface Link {
  send(msg: unknown): void;
  close(): void;
  onopen: () => void;
  onmessage: (msg: unknown) => void;
  onclose: () => void;
}

// ---------- Signal codes ----------

const CODE_PREFIX = "BLEND1";

function toBase64Url(bytes: Uint8Array): string {
  let bin = "";
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function fromBase64Url(text: string): Uint8Array {
  const bin = atob(text.replace(/-/g, "+").replace(/_/g, "/"));
  return Uint8Array.from(bin, (c) => c.charCodeAt(0));
}

async function transform(bytes: Uint8Array, stream: CompressionStream | DecompressionStream): Promise<Uint8Array> {
  const out = new Blob([bytes as BlobPart]).stream().pipeThrough(stream);
  return new Uint8Array(await new Response(out).arrayBuffer());
}

/** Turn an offer or answer into a code: BLEND1 + z (deflated) or j (plain JSON) + base64url. */
export async function encodeSignal(desc: RTCSessionDescriptionInit): Promise<string> {
  const json = new TextEncoder().encode(JSON.stringify({ t: desc.type === "offer" ? "o" : "a", s: desc.sdp }));
  if (typeof CompressionStream !== "undefined") {
    try {
      return `${CODE_PREFIX}z${toBase64Url(await transform(json, new CompressionStream("deflate-raw")))}`;
    } catch {
      /* fall through to uncompressed */
    }
  }
  return `${CODE_PREFIX}j${toBase64Url(json)}`;
}

export class SignalError extends Error {}

/** Read a code (or an invite link containing one) back into an offer or answer. */
export async function decodeSignal(input: string, expect: "offer" | "answer"): Promise<RTCSessionDescriptionInit> {
  const text = input.replace(/\s+/g, "");
  const code = text.includes("join=") ? text.slice(text.indexOf("join=") + 5) : text;
  const kind = expect === "offer" ? "an invite" : "a reply";
  if (!code.startsWith(CODE_PREFIX)) throw new SignalError(`That doesn't look like ${kind} code.`);
  let json: unknown;
  try {
    let bytes = fromBase64Url(code.slice(CODE_PREFIX.length + 1));
    if (code[CODE_PREFIX.length] === "z") {
      if (typeof DecompressionStream === "undefined")
        throw new SignalError("This browser is too old to read that code. Try updating it.");
      bytes = await transform(bytes, new DecompressionStream("deflate-raw"));
    }
    json = JSON.parse(new TextDecoder().decode(bytes));
  } catch (e) {
    if (e instanceof SignalError) throw e;
    throw new SignalError("That code is incomplete or damaged. Copy the whole thing and try again.");
  }
  const { t, s } = (json ?? {}) as { t?: unknown; s?: unknown };
  if (typeof s !== "string" || (t !== "o" && t !== "a")) throw new SignalError(`That doesn't look like ${kind} code.`);
  if ((t === "o") !== (expect === "offer"))
    throw new SignalError(
      expect === "offer"
        ? "That's a reply code. The host pastes it into their game; you need their invite."
        : "That's an invite code. Paste the reply code your friend sends back.",
    );
  return { type: t === "o" ? "offer" : "answer", sdp: s };
}

// ---------- Connection ----------

/**
 * Wait for ICE candidates. Gathering can hang for seconds on an unreachable
 * interface, so once a public (STUN) candidate is in, give stragglers a moment and go.
 */
function gathered(pc: RTCPeerConnection): Promise<void> {
  return new Promise((resolve) => {
    if (pc.iceGatheringState === "complete") return resolve();
    let grace: ReturnType<typeof setTimeout> | undefined;
    const done = () => {
      clearTimeout(timer);
      clearTimeout(grace);
      pc.removeEventListener("icegatheringstatechange", check);
      pc.removeEventListener("icecandidate", onCandidate);
      resolve();
    };
    const check = () => pc.iceGatheringState === "complete" && done();
    const onCandidate = (e: RTCPeerConnectionIceEvent) => {
      if (e.candidate?.type === "srflx" && grace === undefined) grace = setTimeout(done, STRAGGLER_MS);
    };
    const timer = setTimeout(done, GATHER_TIMEOUT_MS);
    pc.addEventListener("icegatheringstatechange", check);
    pc.addEventListener("icecandidate", onCandidate);
  });
}

export class Peer implements Link {
  onopen = () => {};
  onmessage: (msg: unknown) => void = () => {};
  onclose = () => {};
  private pc = new RTCPeerConnection({ iceServers: ICE_SERVERS });
  private channel: RTCDataChannel | null = null;
  private ended = false;

  private constructor() {
    this.pc.addEventListener("connectionstatechange", () => {
      if (this.pc.connectionState === "failed" || this.pc.connectionState === "closed") this.end();
    });
  }

  /** Host: make an invite code. Call `accept` with the guest's reply to connect. */
  static async host(): Promise<{ peer: Peer; code: string }> {
    const peer = new Peer();
    peer.attach(peer.pc.createDataChannel("blend", { ordered: true }));
    await peer.pc.setLocalDescription(await peer.pc.createOffer());
    await gathered(peer.pc);
    return { peer, code: await encodeSignal(peer.pc.localDescription!) };
  }

  /** Guest: answer an invite code. The connection opens once the host enters the reply. */
  static async join(invite: string): Promise<{ peer: Peer; code: string }> {
    const offer = await decodeSignal(invite, "offer");
    const peer = new Peer();
    peer.pc.addEventListener("datachannel", (e) => peer.attach(e.channel));
    try {
      await peer.pc.setRemoteDescription(offer);
      await peer.pc.setLocalDescription(await peer.pc.createAnswer());
    } catch {
      peer.close();
      throw new SignalError("That invite couldn't be used. Ask for a new one.");
    }
    await gathered(peer.pc);
    return { peer, code: await encodeSignal(peer.pc.localDescription!) };
  }

  async accept(reply: string) {
    const answer = await decodeSignal(reply, "answer");
    if (this.pc.signalingState !== "have-local-offer")
      throw new SignalError("This invite was already used. Make a new one.");
    try {
      await this.pc.setRemoteDescription(answer);
    } catch {
      throw new SignalError("That reply doesn't match this invite. Make sure it answers your latest invite.");
    }
  }

  private attach(channel: RTCDataChannel) {
    this.channel = channel;
    channel.addEventListener("open", () => this.onopen());
    channel.addEventListener("close", () => this.end());
    channel.addEventListener("message", (e) => {
      if (typeof e.data !== "string") return;
      let msg: unknown;
      try {
        msg = JSON.parse(e.data);
      } catch {
        return;
      }
      this.onmessage(msg);
    });
  }

  send(msg: unknown) {
    if (this.channel?.readyState === "open") this.channel.send(JSON.stringify(msg));
  }

  private end() {
    if (this.ended) return;
    this.ended = true;
    this.channel?.close();
    this.pc.close();
    this.onclose();
  }

  close() {
    this.onclose = () => {};
    this.end();
  }
}
