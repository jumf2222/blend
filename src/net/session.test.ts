// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createRoot, flush } from "solid-js";
import type { Mark } from "../engine/core";
import { createGame, type Game } from "../game";
import type { Link } from "./rtc";
import { createSession, type Connector, type Session } from "./session";

/** An in-memory stand-in for WebRTC: messages arrive asynchronously, as JSON, in order. */
class FakeLink implements Link {
  onopen = () => {};
  onmessage: (msg: unknown) => void = () => {};
  onclose = () => {};
  other: FakeLink | null = null;
  closed = false;
  send(msg: unknown) {
    const to = this.other;
    const data = JSON.stringify(msg);
    if (to && !this.closed) setTimeout(() => !to.closed && to.onmessage(JSON.parse(data)), 0);
  }
  close() {
    if (this.closed) return;
    this.closed = true;
    const to = this.other;
    if (to) setTimeout(() => to.closed || ((to.closed = true), to.onclose()), 0);
  }
}

function fakeNetwork(): Connector {
  const offers = new Map<string, FakeLink>();
  const replies = new Map<string, FakeLink>();
  let n = 0;
  return {
    async host() {
      const link = Object.assign(new FakeLink(), {
        async accept(code: string) {
          const guest = replies.get(code);
          if (!guest) throw new Error("bad reply");
          link.other = guest;
          guest.other = link;
          setTimeout(() => {
            link.onopen();
            guest.onopen();
          }, 0);
        },
      });
      const code = `OFFER-${++n}`;
      offers.set(code, link);
      return { peer: link, code };
    },
    async join(code: string) {
      if (!offers.has(code)) throw new Error("bad invite");
      const link = new FakeLink();
      const reply = `REPLY-${++n}`;
      replies.set(reply, link);
      return { peer: link, code: reply };
    },
  };
}

/** Let queued messages arrive and Solid apply its updates. */
async function settle() {
  for (let i = 0; i < 6; i++) {
    await new Promise((r) => setTimeout(r, 0));
    flush();
  }
}

const disposers: (() => void)[] = [];
function player(hash: string): { game: Game; session: Session } {
  history.replaceState(null, "", `#${hash}`);
  return createRoot((dispose) => {
    disposers.push(dispose);
    const game = createGame();
    return { game, session: createSession(game, net) };
  });
}

let net: Connector;
beforeEach(() => {
  localStorage.clear();
  net = fakeNetwork();
});
afterEach(() => {
  disposers.splice(0).forEach((d) => d());
});

async function connect(mode: "coop" | "versus", hostHash = "5m-11", guestHash = "6e-2") {
  const a = player(hostHash);
  const b = player(guestHash);
  flush();
  await a.session.actions.host(mode);
  await b.session.actions.join(a.session.invite());
  await a.session.actions.accept(b.session.reply());
  await settle();
  return { host: a, guest: b };
}

const freeCells = (g: Game) => g.puzzle().clues.flatMap((c, i) => (c === null ? [i] : []));
const solutionMark = (g: Game, i: number): Mark => {
  const v = g.puzzle().solution[i];
  return v === "." ? "x" : v;
};

describe("co-op", () => {
  it("shares the host's puzzle and board, then syncs moves both ways", async () => {
    const a = player("5m-11");
    flush();
    const [first, second, third] = freeCells(a.game);
    a.game.actions.set(first, "R");
    flush();
    const b = player("6e-2");
    flush();
    await a.session.actions.host("coop");
    await b.session.actions.join(a.session.invite());
    expect(b.session.status()).toBe("replying");
    await a.session.actions.accept(b.session.reply());
    await settle();

    expect(a.session.status()).toBe("connected");
    expect(b.session.status()).toBe("connected");
    expect(b.game.puzzle().id).toBe("5m-11");
    expect(b.game.state.multi).toBe("coop");
    expect(b.game.state.guest).toBe(true);
    expect(b.game.state.board[first]).toBe("R");

    b.game.actions.set(second, "Y");
    flush();
    expect(b.game.state.board[second]).toBe("Y"); // shows at once
    await settle();
    expect(a.game.state.board[second]).toBe("Y");

    a.game.actions.toggleNote(third, "B");
    flush();
    await settle();
    expect(b.game.state.notes[third]).toBe(8);
  });

  it("ends with the same board when both players change the same cell at once", async () => {
    const { host, guest } = await connect("coop");
    const [cell, other] = freeCells(host.game);
    host.game.actions.set(cell, "R");
    guest.game.actions.set(cell, "B");
    guest.game.actions.set(other, "x");
    flush();
    await settle();
    expect([...guest.game.state.board]).toEqual([...host.game.state.board]);
    expect(host.game.state.board[other]).toBe("x");
  });

  it("wins together when the shared board is solved", async () => {
    const { host, guest } = await connect("coop");
    const cells = freeCells(host.game);
    cells.forEach((i, k) => {
      const g = k % 2 ? guest.game : host.game;
      g.actions.set(i, solutionMark(g, i));
      flush();
    });
    await settle();
    expect(host.game.state.won).toBe(true);
    expect(guest.game.state.won).toBe(true);
  });

  it("lets only the host change puzzles", async () => {
    const { host, guest } = await connect("coop");
    guest.game.actions.newPuzzle(7, "hard");
    flush();
    expect(guest.game.puzzle().id).toBe("5m-11");
    host.game.actions.newPuzzle(6, "easy");
    flush();
    await settle();
    expect(host.game.puzzle().id).toMatch(/^6e-/);
    expect(guest.game.puzzle().id).toBe(host.game.puzzle().id);
    expect(guest.game.state.board.every((m) => m === "")).toBe(true);
  });
});

describe("versus", () => {
  it("races on a fresh puzzle, shares progress, and knows who won", async () => {
    const { host, guest } = await connect("versus");
    const id = host.game.puzzle().id;
    expect(id).not.toBe("5m-11");
    expect(id).toMatch(/^5m-/);
    expect(guest.game.puzzle().id).toBe(id);
    expect(guest.game.state.multi).toBe("versus");

    // Placing drops on one board doesn't touch the other, but the count is shared.
    const cells = freeCells(guest.game);
    const drops = cells.filter((i) => guest.game.puzzle().solution[i] !== ".");
    guest.game.actions.set(drops[0], solutionMark(guest.game, drops[0]));
    flush();
    await settle();
    expect(host.game.state.board[drops[0]]).toBe("");
    expect(host.session.opponent()?.placed).toBe(1);

    for (const i of cells) {
      guest.game.actions.set(i, solutionMark(guest.game, i));
      flush();
    }
    await settle();
    expect(guest.game.state.won).toBe(true);
    expect(guest.session.result()).toBe("won");
    expect(host.session.opponent()?.won).toBe(true);
    expect(host.session.result()).toBe("lost");
  });

  it("starts a new round when the host switches mode", async () => {
    const { host, guest } = await connect("coop");
    host.session.actions.switchMode("versus");
    flush();
    await settle();
    expect(guest.session.mode()).toBe("versus");
    expect(guest.game.state.multi).toBe("versus");
    expect(guest.game.puzzle().id).toBe(host.game.puzzle().id);
  });
});

describe("leaving", () => {
  it("tells the other player and puts the leaver back on their own game", async () => {
    const { host, guest } = await connect("coop");
    guest.session.actions.leave();
    flush();
    await settle();
    expect(guest.session.status()).toBe("idle");
    expect(guest.game.state.multi).toBe(null);
    expect(host.session.status()).toBe("closed");
    expect(host.session.notice()).toMatch(/left/);
    host.session.actions.leave();
    flush();
    expect(host.game.state.multi).toBe(null);
  });
});
