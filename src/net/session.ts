// A two-player session on top of a peer-to-peer link.
//
// Co-op: one shared board. The host's board is the source of truth. Guest moves
// show at once and are sent to the host, who applies them in order and sends back
// the whole board (a few hundred bytes) with the last guest move it included.
// The guest then replays any moves the host hasn't seen yet, so both boards end
// up the same even when both players tap at the same moment.
//
// Versus: the same puzzle, separate boards, a race. Players only see how many
// drops the other has placed (not where) and their finishing time.

import { createContext, createEffect, createMemo, createSignal } from "solid-js";
import type { Mark, Puzzle } from "../engine/core";
import { generate, randomSeed } from "../engine/generate";
import type { CellSet, Game, Multi } from "../game";
import { Peer, SignalError, type Link } from "./rtc";

/** Bump when the messages change, so mismatched versions say so instead of misbehaving. */
export const PROTOCOL = 1;
const CONNECT_TIMEOUT_MS = 25000;

export type Status = "idle" | "creating" | "inviting" | "replying" | "connecting" | "connected" | "closed" | "error";
export type Role = "host" | "guest";

export interface Opponent {
  placed: number;
  hints: number;
  won: boolean;
  /** Finishing time in seconds, once won. */
  time: number;
}

type HostLink = Link & { accept(reply: string): Promise<void> };
/** How connections are made; tests swap in an in-memory one. */
export interface Connector {
  host(): Promise<{ peer: HostLink; code: string }>;
  join(invite: string): Promise<{ peer: Link; code: string }>;
}
const webrtc: Connector = { host: () => Peer.host(), join: (code) => Peer.join(code) };

type Msg =
  | { t: "hello"; v: number }
  | { t: "start"; round: number; mode: Multi; id: string; board?: Mark[]; notes?: number[]; elapsed: number }
  | { t: "op"; round: number; seq: number; sets: CellSet[] }
  | { t: "state"; round: number; ack: number; board: Mark[]; notes: number[] }
  | { t: "progress"; round: number; placed: number; hints: number; won: boolean; time: number }
  | { t: "bye" };

// ---------- Validation: everything from the other side is checked before use ----------

const MARKS = new Set<unknown>(["", "R", "Y", "B", "x"]);
const isInt = (v: unknown, min: number, max: number): v is number =>
  typeof v === "number" && Number.isInteger(v) && v >= min && v <= max;
const isNotes = (v: unknown) => isInt(v, 0, 14) && (v & 1) === 0;
const isMarkList = (v: unknown, len: number): v is Mark[] => Array.isArray(v) && v.length === len && v.every((m) => MARKS.has(m));
const isNotesList = (v: unknown, len: number): v is number[] => Array.isArray(v) && v.length === len && v.every(isNotes);

function validSets(v: unknown, p: Puzzle): v is CellSet[] {
  const cells = p.size * p.size;
  return (
    Array.isArray(v) &&
    v.length <= cells * 2 &&
    v.every(
      (s) =>
        s &&
        isInt(s.cell, 0, cells - 1) &&
        p.clues[s.cell] === null &&
        ((s.kind === "mark" && MARKS.has(s.value)) || (s.kind === "notes" && isNotes(s.value))),
    )
  );
}

function applySets(board: Mark[], notes: number[], sets: CellSet[]) {
  for (const s of sets) {
    if (s.kind === "mark") board[s.cell] = s.value;
    else notes[s.cell] = s.value;
  }
}

const message = (e: unknown) =>
  e instanceof SignalError ? e.message : "Something went wrong setting up the connection. Try again.";

export function createSession(game: Game, connector: Connector = webrtc) {
  const [status, setStatus] = createSignal<Status>("idle");
  const [role, setRole] = createSignal<Role | null>(null);
  const [mode, setMode] = createSignal<Multi>("coop");
  const [invite, setInvite] = createSignal("");
  const [reply, setReply] = createSignal("");
  const [error, setError] = createSignal<string | null>(null);
  const [notice, setNotice] = createSignal<string | null>(null);
  const [opponent, setOpponent] = createSignal<Opponent | null>(null);
  /** An invite code from a #join= link, waiting for the player to accept it. */
  const [incoming, setIncoming] = createSignal<string | null>(null);

  let link: Link | null = null;
  /** Mirrors status() === "connected" without waiting for Solid to apply the update. */
  let open = false;
  let hostLink: HostLink | null = null;
  /** Bumped on every reset, so a slow setup step can tell it was cancelled. */
  let attempt = 0;
  let connectTimer: ReturnType<typeof setTimeout> | undefined;
  let round = 0;
  // Co-op bookkeeping: guest move numbers, moves the host hasn't confirmed, last move the host applied.
  let seq = 0;
  let pending: { seq: number; sets: CellSet[] }[] = [];
  let ack = 0;

  const send = (msg: Msg) => {
    if (open) link?.send(msg);
  };

  function reset() {
    attempt++;
    open = false;
    clearTimeout(connectTimer);
    if (link) {
      const old = link;
      link.onclose = () => {};
      // Give a goodbye message a moment to go out before closing.
      setTimeout(() => old.close(), 150);
    }
    link = hostLink = null;
    round = seq = ack = 0;
    pending = [];
    setStatus("idle");
    setRole(null);
    setInvite("");
    setReply("");
    setError(null);
    setNotice(null);
    setOpponent(null);
  }

  function fail(text: string) {
    const r = role();
    reset();
    setRole(r);
    setError(text);
    setStatus("error");
  }

  function wire(l: Link) {
    link = l;
    l.onopen = () => {
      clearTimeout(connectTimer);
      open = true;
      setStatus("connected");
      setError(null);
      send({ t: "hello", v: PROTOCOL });
      if (role() === "host") startRound(mode(), { share: true });
    };
    l.onmessage = (m) => receive(m as Msg);
    l.onclose = () => {
      open = false;
      if (status() === "connected") {
        setStatus("closed");
        setNotice("The connection was lost.");
      } else if (["creating", "inviting", "replying", "connecting"].includes(status()))
        fail("Couldn't connect. Some mobile and work networks block direct connections; try both joining the same Wi-Fi.");
    };
  }

  /** Host: begin a round. `share` keeps the current board (co-op); otherwise a fresh puzzle. */
  function startRound(m: Multi, opts: { share?: boolean; puzzle?: Puzzle }) {
    round++;
    seq = ack = 0;
    pending = [];
    setMode(m);
    setOpponent({ placed: 0, hints: 0, won: false, time: 0 });
    const cur = game.puzzle();
    const keep = m === "coop" && opts.share && !opts.puzzle && !game.state.won;
    const p = opts.puzzle ?? (keep ? cur : generate(cur.size, cur.difficulty, randomSeed()));
    const snap = keep ? game.net.snapshot() : { board: undefined, notes: undefined, elapsed: 0 };
    game.net.start(p, { multi: m, guest: false, ...snap });
    send({ t: "start", round, mode: m, id: p.id, board: snap.board, notes: snap.notes, elapsed: snap.elapsed });
  }

  function receive(msg: Msg) {
    if (!msg || typeof msg !== "object") return;
    const host = role() === "host";
    const p = game.puzzle();
    const cells = p.size * p.size;
    switch (msg.t) {
      case "hello":
        if (msg.v !== PROTOCOL)
          fail("You and your friend have different versions of Blend. Both reload the page, then try again.");
        return;
      case "bye":
        open = false;
        setStatus("closed");
        setNotice("Your friend left the game.");
        return;
      case "start": {
        if (host || !isInt(msg.round, 1, 1e9) || (msg.mode !== "coop" && msg.mode !== "versus")) return;
        if (typeof msg.id !== "string" || !isInt(msg.elapsed, 0, 1e7)) return;
        const ok = game.net.start(msg.id, {
          multi: msg.mode,
          guest: true,
          board: Array.isArray(msg.board) && msg.board.every((m) => MARKS.has(m)) ? msg.board : undefined,
          notes: Array.isArray(msg.notes) && msg.notes.every(isNotes) ? msg.notes : undefined,
          elapsed: msg.elapsed,
        });
        if (!ok) return fail("Your friend picked a puzzle this version of Blend can't open. Both reload, then try again.");
        round = msg.round;
        seq = 0;
        pending = [];
        setMode(msg.mode);
        setOpponent({ placed: 0, hints: 0, won: false, time: 0 });
        return;
      }
      case "op": {
        if (!host || msg.round !== round || game.state.multi !== "coop") return;
        if (!isInt(msg.seq, ack + 1, 1e9) || !validSets(msg.sets, p)) return;
        const { board, notes } = game.net.snapshot();
        applySets(board, notes, msg.sets);
        ack = msg.seq;
        game.net.replaceBoard(board, notes);
        send({ t: "state", round, ack, board, notes });
        return;
      }
      case "state": {
        if (host || msg.round !== round || game.state.multi !== "coop") return;
        if (!isInt(msg.ack, 0, 1e9) || !isMarkList(msg.board, cells) || !isNotesList(msg.notes, cells)) return;
        pending = pending.filter((q) => q.seq > msg.ack);
        const board = [...msg.board];
        const notes = [...msg.notes];
        for (const q of pending) applySets(board, notes, q.sets);
        game.net.replaceBoard(board, notes);
        return;
      }
      case "progress": {
        if (msg.round !== round || game.state.multi !== "versus") return;
        if (!isInt(msg.placed, 0, cells) || !isInt(msg.hints, 0, 1e6) || !isInt(msg.time, 0, 1e7)) return;
        setOpponent({ placed: msg.placed, hints: msg.hints, won: msg.won === true, time: msg.time });
        return;
      }
    }
  }

  game.net.setHooks({
    onLocalChange(sets, board, notes) {
      if (!open || game.state.multi !== "coop") return;
      if (role() === "host") send({ t: "state", round, ack, board, notes });
      else {
        seq++;
        pending.push({ seq, sets });
        send({ t: "op", round, seq, sets });
      }
    },
    onPick(puzzle) {
      if (role() === "host" && open) startRound(mode(), { puzzle });
    },
  });

  // Versus: tell the other player how far along you are.
  createEffect(
    () =>
      status() === "connected" && game.state.multi === "versus"
        ? {
            placed: game.state.board.filter((m) => m === "R" || m === "Y" || m === "B").length,
            hints: game.state.hints,
            won: game.state.won,
            time: game.state.won ? game.state.elapsed : 0,
          }
        : null,
    (p) => {
      if (p) send({ t: "progress", round, ...p });
    },
  );

  /** Versus outcome so far, from your side. */
  const result = createMemo((): "won" | "lost" | "tie" | null => {
    if (game.state.multi !== "versus") return null;
    const o = opponent();
    const me = game.state.won ? game.state.elapsed : null;
    const them = o?.won ? o.time : null;
    if (me === null && them === null) return null;
    if (them === null) return "won";
    if (me === null) return "lost";
    return me < them ? "won" : me > them ? "lost" : "tie";
  });

  const actions = {
    /** Host: make an invite for a game in this mode. */
    async host(m: Multi) {
      reset();
      const mine = attempt;
      setRole("host");
      setMode(m);
      setStatus("creating");
      try {
        const { peer, code } = await connector.host();
        if (mine !== attempt) return peer.close();
        hostLink = peer;
        wire(peer);
        setInvite(code);
        setStatus("inviting");
      } catch (e) {
        if (mine === attempt) fail(message(e));
      }
    },
    /** Host: connect using the guest's reply code. */
    async accept(code: string) {
      if (!hostLink || status() !== "inviting") return;
      const mine = attempt;
      setError(null);
      try {
        await hostLink.accept(code);
        if (mine !== attempt) return;
        if (status() === "inviting") setStatus("connecting");
        connectTimer = setTimeout(() => {
          if (mine === attempt && status() === "connecting")
            fail("Couldn't connect. Some mobile and work networks block direct connections; try both joining the same Wi-Fi.");
        }, CONNECT_TIMEOUT_MS);
      } catch (e) {
        if (mine === attempt) setError(message(e));
      }
    },
    /** Guest: answer an invite code and get a reply code to send back. */
    async join(code: string) {
      reset();
      const mine = attempt;
      setIncoming(null);
      setRole("guest");
      setStatus("creating");
      try {
        const { peer, code: answer } = await connector.join(code);
        if (mine !== attempt) return peer.close();
        wire(peer);
        setReply(answer);
        if (status() === "creating") setStatus("replying");
      } catch (e) {
        if (mine === attempt) fail(message(e));
      }
    },
    /** Host, while connected: switch mode, which starts a new round. */
    switchMode(m: Multi) {
      if (role() === "host" && open && m !== mode()) startRound(m, {});
    },
    /** Leave or cancel, and go back to playing alone. */
    leave() {
      send({ t: "bye" });
      reset();
      game.net.end();
    },
    dismissIncoming() {
      setIncoming(null);
    },
  };

  // Invite links: #join=<code>. Picked up at startup and while the page is open.
  const takeInvite = () => {
    const hash = location.hash;
    if (!hash.startsWith("#join=")) return;
    setIncoming(hash.slice(6));
    history.replaceState(null, "", `#${game.puzzle().id}`);
  };
  takeInvite();
  window.addEventListener("hashchange", takeInvite);
  window.addEventListener("pagehide", () => send({ t: "bye" }));

  return { status, role, mode, invite, reply, error, notice, opponent, incoming, result, actions };
}

export type Session = ReturnType<typeof createSession>;
export const SessionContext = createContext<Session>();
