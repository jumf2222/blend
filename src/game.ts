// Game state: the current puzzle, the player's marks, history, timer and stats.

import { createContext, createEffect, createMemo, createSignal, createStore, onSettled } from "solid-js";
import { findConflicts, findHint, findMistakes, isSolved, type Hint } from "./engine/analyze";
import { DROP_BIT, type Difficulty, type Drop, type Mark, type Puzzle } from "./engine/core";
import { dailySpec, generate, parsePuzzleId, randomSeed } from "./engine/generate";
import { dailyStreak, loadGames, loadLastId, loadStats, saveGame, saveStats, type Stats } from "./storage";

export type Tool = "cycle" | "R" | "Y" | "B" | "x";
export type Mode = "daily" | "free";
export type Multi = "coop" | "versus";

/** A cell's new value, as sent between players in co-op. */
export type CellSet = { cell: number; kind: "mark"; value: Mark } | { cell: number; kind: "notes"; value: number };

/** Callbacks a multiplayer session hooks into the game with. */
export interface GameHooks {
  /** The player changed cells; `board` and `notes` are the board after the change. */
  onLocalChange?(sets: CellSet[], board: Mark[], notes: number[]): void;
  /** In a multiplayer game, the host picked another puzzle (New puzzle, daily, link). */
  onPick?(puzzle: Puzzle): void;
}

/** One undoable cell change: either the placed mark or the cell's notes (a RED|YELLOW|BLUE bitmask). */
type Change =
  | { cell: number; kind: "mark"; from: Mark; to: Mark }
  | { cell: number; kind: "notes"; from: number; to: number };
type Edit = { cell: number; kind: "mark"; to: Mark } | { cell: number; kind: "notes"; to: number };

const markEdit = (cell: number, to: Mark): Edit => ({ cell, kind: "mark", to });
const isDrop = (t: string): t is Drop => t === "R" || t === "Y" || t === "B";

interface GameState {
  mode: Mode;
  daily: string | null;
  board: Mark[];
  /** Pencil marks per cell: which drop colors the player thinks are possible. */
  notes: number[];
  past: Change[][];
  future: Change[][];
  elapsed: number;
  hints: number;
  checks: number;
  won: boolean;
  /** Cells flagged wrong by "Check"; cleared when the cell changes. */
  flagged: number[];
  message: string | null;
  showWin: boolean;
  /** Multiplayer mode, or null when playing alone. */
  multi: Multi | null;
  /** Joined someone else's multiplayer game: the host picks the puzzles. */
  guest: boolean;
}

const CYCLE: Mark[] = ["", "R", "Y", "B", "x"];

interface Start {
  puzzle: Puzzle;
  mode: Mode;
  daily: string | null;
}

function todaysDaily(): Start {
  const spec = dailySpec(new Date());
  return { puzzle: generate(spec.size, spec.difficulty, spec.seed), mode: "daily", daily: spec.date };
}

/** Resolve a puzzle id (from the URL or storage) into a puzzle; daily if it matches today's. */
function fromId(id: string | null | undefined): Start | null {
  const parsed = id ? parsePuzzleId(id) : null;
  if (!parsed) return null;
  const today = todaysDaily();
  if (today.puzzle.id === id) return today;
  return { puzzle: generate(parsed.size, parsed.difficulty, parsed.seed), mode: "free", daily: null };
}

function freshState(start: Start): GameState {
  const saved = loadGames()[start.puzzle.id];
  const n = start.puzzle.size;
  const board = saved?.board?.length === n * n ? saved.board : Array<Mark>(n * n).fill("");
  const notes = saved?.notes?.length === n * n ? saved.notes : Array<number>(n * n).fill(0);
  return {
    mode: start.mode,
    daily: start.daily,
    board,
    notes,
    past: [],
    future: [],
    elapsed: saved?.elapsed ?? 0,
    hints: saved?.hints ?? 0,
    checks: saved?.checks ?? 0,
    won: saved?.won ?? false,
    flagged: [],
    message: null,
    showWin: false,
    multi: null,
    guest: false,
  };
}

function initialStart(): Start {
  const hash = typeof location !== "undefined" ? location.hash.slice(1) : "";
  if (hash === "daily") return todaysDaily();
  return fromId(hash) ?? fromId(loadLastId()) ?? todaysDaily();
}

export function createGame() {
  const start = initialStart();
  const [puzzle, setPuzzle] = createSignal<Puzzle>(start.puzzle);
  const [state, setState] = createStore<GameState>(freshState(start));
  const [tool, setTool] = createSignal<Tool>("cycle");
  const [notesMode, setNotesModeSignal] = createSignal(false);
  // Notes only take a color, so entering notes mode swaps Cycle/Empty for Red and
  // leaving it puts that tool back.
  let toolBeforeNotes: Tool | null = null;
  function setNotesMode(on: boolean) {
    if (on === notesMode()) return;
    setNotesModeSignal(on);
    if (on && !isDrop(tool())) {
      toolBeforeNotes = tool();
      setTool("R");
    } else if (!on && toolBeforeNotes) {
      setTool(toolBeforeNotes);
      toolBeforeNotes = null;
    }
  }
  const [stats, setStats] = createSignal<Stats>(loadStats());
  // Hints are replaced wholesale, so they live in a signal rather than the store.
  const [hint, setHint] = createSignal<Hint | null>(null);

  let hooks: GameHooks = {};
  // Multiplayer games time by the wall clock so both players' timers agree
  // (and backgrounding the app doesn't pause a race).
  let clockStart = 0;

  const conflicts = createMemo(() => findConflicts(puzzle(), state.board));
  const streak = createMemo(() => dailyStreak(stats(), new Date()));
  const hintCells = createMemo(() => {
    const h = hint();
    const cells = new Set<number>();
    if (h?.kind === "deduction") for (const r of h.reasons) for (const c of r.cells) cells.add(c);
    return cells;
  });

  function load(next: Start) {
    setPuzzle(next.puzzle);
    setHint(null);
    setState(() => freshState(next));
  }

  function recordWin() {
    const s = loadStats();
    s.solved++;
    // Daily streaks are for solving alone.
    if (!state.multi && state.mode === "daily" && state.daily && !s.daily[state.daily])
      s.daily[state.daily] = { time: state.elapsed, hints: state.hints };
    saveStats(s);
    setStats(s);
  }

  // Consecutive mark edits on the same cell (cycling R → Y → B, or R then Y on the
  // keyboard) merge into one history step. That way notes auto-erased for a color you
  // only passed through come back, and one Undo returns the cell to where it started.
  let mergeCell = -1;

  /**
   * Apply one undoable action. Placing a drop also erases that color's notes from the
   * rest of its row and column. `merge` names the cell for player edits that may merge.
   */
  function apply(edits: Edit[], merge = -1) {
    if (state.won) return;
    const p = puzzle();
    const n = p.size;
    const last = state.past[state.past.length - 1];
    const merging = merge >= 0 && merge === mergeCell && !!last;
    // The state this action starts from: now, or from before the step it merges into.
    const baseBoard = state.board.slice();
    const baseNotes = state.notes.slice();
    if (merging)
      for (const c of last) {
        if (c.kind === "mark") baseBoard[c.cell] = c.from;
        else baseNotes[c.cell] = c.from;
      }
    const board = baseBoard.slice();
    const notes = baseNotes.slice();
    for (const e of edits) {
      if (p.clues[e.cell] !== null) continue;
      if (e.kind === "notes") {
        notes[e.cell] = e.to;
        continue;
      }
      board[e.cell] = e.to;
      if (isDrop(e.to)) {
        const bit = DROP_BIT[e.to];
        const r = Math.floor(e.cell / n);
        const c = e.cell % n;
        for (let k = 0; k < n; k++)
          for (const j of [r * n + k, k * n + c]) if (j !== e.cell) notes[j] &= ~bit;
      }
    }
    const diff = (fromBoard: readonly Mark[], fromNotes: readonly number[]) => {
      const out: Change[] = [];
      for (let i = 0; i < n * n; i++) {
        if (fromBoard[i] !== board[i]) out.push({ cell: i, kind: "mark", from: fromBoard[i], to: board[i] });
        if (fromNotes[i] !== notes[i]) out.push({ cell: i, kind: "notes", from: fromNotes[i], to: notes[i] });
      }
      return out;
    };
    const now = diff(state.board, state.notes);
    if (!now.length) return;
    if (merging) {
      const step = diff(baseBoard, baseNotes);
      commit(now, "amend", step);
      // Cycled all the way back: the merged step is gone, so the next edit can't merge into it.
      mergeCell = step.length ? merge : -1;
    } else {
      commit(now, "do");
      mergeCell = merge;
    }
  }

  /** Write changes to the board. "amend" replaces the last history step with `step`. */
  function commit(changes: Change[], kind: "do" | "undo" | "redo" | "amend", step: Change[] = []) {
    mergeCell = -1;
    const marks = changes.filter((c) => c.kind === "mark");
    const sets: CellSet[] = changes.map((c) =>
      c.kind === "mark"
        ? { cell: c.cell, kind: "mark", value: kind === "undo" ? c.from : c.to }
        : { cell: c.cell, kind: "notes", value: kind === "undo" ? c.from : c.to },
    );
    const nextBoard = state.board.slice();
    const nextNotes = state.notes.slice();
    for (const c of sets) {
      if (c.kind === "mark") nextBoard[c.cell] = c.value;
      else nextNotes[c.cell] = c.value;
    }
    const won = marks.length > 0 && isSolved(puzzle(), nextBoard);
    const touched = new Set(marks.map((c) => c.cell));
    setState((s) => {
      for (const c of changes) {
        if (c.kind === "mark") s.board[c.cell] = kind === "undo" ? c.from : c.to;
        else s.notes[c.cell] = kind === "undo" ? c.from : c.to;
      }
      if (kind === "do") {
        s.past.push(changes);
        s.future = [];
      } else if (kind === "amend") {
        s.past.pop();
        if (step.length) s.past.push(step);
        s.future = [];
      } else if (kind === "undo") {
        s.past.pop();
        s.future.push(changes);
      } else {
        s.future.pop();
        s.past.push(changes);
      }
      s.flagged = s.flagged.filter((i) => !touched.has(i));
      s.message = null;
      if (won) {
        s.won = true;
        s.showWin = true;
      }
    });
    // Notes don't change what a hint would say, so only mark changes clear it.
    if (marks.length) setHint(null);
    if (won) recordWin();
    hooks.onLocalChange?.(sets, nextBoard, nextNotes);
  }

  /** Show a board that changed from outside (the other player in co-op). Not undoable. */
  function replaceBoard(board: Mark[], notes: number[]) {
    const changed = new Set<number>();
    for (let i = 0; i < board.length; i++) if (board[i] !== state.board[i]) changed.add(i);
    const won = !state.won && changed.size > 0 && isSolved(puzzle(), board);
    setState((s) => {
      for (let i = 0; i < board.length; i++) {
        if (s.board[i] !== board[i]) s.board[i] = board[i];
        if (s.notes[i] !== notes[i]) s.notes[i] = notes[i];
      }
      s.flagged = s.flagged.filter((i) => !changed.has(i));
      if (won) {
        s.won = true;
        s.showWin = true;
      }
    });
    if (changed.size) setHint(null);
    if (won) recordWin();
  }

  const actions = {
    activate(i: number) {
      const t = tool();
      const cur = state.board[i];
      if (notesMode() && isDrop(t)) actions.toggleNote(i, t);
      else if (t === "cycle") apply([markEdit(i, CYCLE[(CYCLE.indexOf(cur) + 1) % CYCLE.length])], i);
      else apply([markEdit(i, cur === t ? "" : t)], i);
    },
    toggleEmpty(i: number) {
      apply([markEdit(i, state.board[i] === "x" ? "" : "x")], i);
    },
    set(i: number, m: Mark) {
      apply([markEdit(i, m)], i);
    },
    /** Toggle a pencil mark. Notes only go on blank cells (they'd be hidden under a mark). */
    toggleNote(i: number, d: Drop) {
      if (state.board[i] !== "") return;
      apply([{ cell: i, kind: "notes", to: (state.notes[i] ?? 0) ^ DROP_BIT[d] }]);
    },
    /** Clear a cell's mark, or its notes if it has no mark. */
    clear(i: number) {
      if (state.board[i] !== "") apply([markEdit(i, "")], i);
      else apply([{ cell: i, kind: "notes", to: 0 }]);
    },
    setNotesMode,
    toggleNotesMode() {
      setNotesMode(!notesMode());
    },
    undo() {
      if (state.won) return;
      const last = state.past[state.past.length - 1];
      if (!last) return;
      commit(last.map((c) => ({ ...c })), "undo");
    },
    redo() {
      if (state.won) return;
      const next = state.future[state.future.length - 1];
      if (!next) return;
      commit(next.map((c) => ({ ...c })), "redo");
    },
    restart() {
      if (state.won) return;
      apply(state.board.flatMap((_, cell): Edit[] => [markEdit(cell, ""), { cell, kind: "notes", to: 0 }]));
    },
    check() {
      if (state.won) return;
      const wrong = findMistakes(puzzle(), state.board);
      const filled = state.board.filter((m) => m).length;
      setHint(null);
      setState((s) => {
        s.checks++;
        s.flagged = wrong;
        s.message = wrong.length
          ? `${wrong.length} ${wrong.length === 1 ? "entry is" : "entries are"} wrong (marked).`
          : filled
            ? "Everything so far is correct."
            : "Nothing to check yet.";
      });
    },
    hint() {
      if (state.won) return;
      const h = findHint(puzzle(), state.board);
      setHint(h);
      setState((s) => {
        s.message = null;
        if (h.kind !== "none") s.hints++;
      });
    },
    applyHint() {
      const h = hint();
      if (h?.kind === "deduction") apply([markEdit(h.cell, h.mark)]);
      else if (h?.kind === "mistake") apply([markEdit(h.cell, "")]);
    },
    dismiss() {
      setHint(null);
      setState((s) => {
        s.message = null;
      });
    },
    closeWin() {
      setState((s) => {
        s.showWin = false;
      });
    },
    openWin() {
      setState((s) => {
        s.showWin = true;
      });
    },
    newPuzzle(size: number, difficulty: Difficulty) {
      pick({ puzzle: generate(size, difficulty, randomSeed()), mode: "free", daily: null });
    },
    daily() {
      pick(todaysDaily());
    },
    loadId(id: string) {
      const next = fromId(id);
      if (next && next.puzzle.id !== puzzle().id) pick(next);
    },
  };

  /** Switch puzzles. In multiplayer only the host can, and the session starts a new round. */
  function pick(next: Start) {
    if (state.guest) return;
    if (state.multi) hooks.onPick?.(next.puzzle);
    else load(next);
  }

  /** What a multiplayer session uses to drive the game. */
  const net = {
    setHooks(h: GameHooks) {
      hooks = h;
    },
    /** Start a shared game on `p` (a puzzle or its id), from this board or a blank one. */
    start(
      p: Puzzle | string,
      opts: { multi: Multi; guest: boolean; board?: Mark[]; notes?: number[]; elapsed?: number },
    ): boolean {
      const next = typeof p === "string" ? fromId(p) : { puzzle: p, mode: "free" as const, daily: null };
      if (!next) return false;
      const n = next.puzzle.size;
      const elapsed = opts.elapsed ?? 0;
      setPuzzle(next.puzzle);
      setHint(null);
      mergeCell = -1;
      clockStart = Date.now() - elapsed * 1000;
      setState(() => ({
        ...freshState(next),
        board: opts.board?.length === n * n ? [...opts.board] : Array<Mark>(n * n).fill(""),
        notes: opts.notes?.length === n * n ? [...opts.notes] : Array<number>(n * n).fill(0),
        elapsed,
        hints: 0,
        checks: 0,
        won: false,
        multi: opts.multi,
        guest: opts.guest,
      }));
      return true;
    },
    /** Back to playing alone: reload this puzzle with your own saved progress. */
    end() {
      if (!state.multi) return;
      load(fromId(puzzle().id) ?? todaysDaily());
    },
    replaceBoard,
    /** The board as it stands (read before making changes in the same tick). */
    snapshot() {
      return { board: [...state.board] as Mark[], notes: [...state.notes] as number[], elapsed: state.elapsed };
    },
  };

  // Persist progress for this puzzle. A versus race, or a co-op game you joined,
  // isn't saved: it would overwrite your own progress on the same puzzle.
  createEffect(
    () =>
      state.multi === "versus" || state.guest
        ? null
        : {
            id: puzzle().id,
            mode: state.mode,
            daily: state.daily ?? undefined,
            board: [...state.board] as Mark[],
            notes: [...state.notes] as number[],
            elapsed: state.elapsed,
            hints: state.hints,
            checks: state.checks,
            won: state.won,
          },
    (game) => {
      if (game) saveGame({ ...game, savedAt: Date.now() });
    },
  );

  // Keep the URL shareable: #<puzzle id>.
  createEffect(
    () => puzzle().id,
    (id) => {
      if (location.hash.slice(1) !== id) history.replaceState(null, "", `#${id}`);
    },
  );

  onSettled(() => {
    const timer = setInterval(() => {
      if (state.won) return;
      if (state.multi) {
        const elapsed = Math.floor((Date.now() - clockStart) / 1000);
        if (elapsed !== state.elapsed)
          setState((s) => {
            s.elapsed = elapsed;
          });
      } else if (document.visibilityState === "visible")
        setState((s) => {
          s.elapsed++;
        });
    }, 1000);
    const onHash = () => {
      if (!state.guest) actions.loadId(location.hash.slice(1));
    };
    window.addEventListener("hashchange", onHash);
    return () => {
      clearInterval(timer);
      window.removeEventListener("hashchange", onHash);
    };
  });

  return { puzzle, state, hint, tool, setTool, notesMode, net, conflicts, hintCells, stats, streak, actions };
}

export type Game = ReturnType<typeof createGame>;
export const GameContext = createContext<Game>();

export const formatTime = (s: number) => {
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const sec = String(s % 60).padStart(2, "0");
  return h ? `${h}:${String(m).padStart(2, "0")}:${sec}` : `${m}:${sec}`;
};
