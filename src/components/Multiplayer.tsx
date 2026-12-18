import { createEffect, createSignal, For, Show, useContext } from "solid-js";
import { GameContext, formatTime, type Multi } from "../game";
import { SessionContext } from "../net/session";

const MODES: { mode: Multi; label: string; text: string }[] = [
  { mode: "coop", label: "Co-op", text: "Solve one board together. Every move shows up for both of you." },
  { mode: "versus", label: "Versus", text: "Same puzzle, separate boards. First to solve it wins." },
];

const canShare = () => typeof navigator !== "undefined" && typeof navigator.share === "function";
const canPaste = () => typeof navigator !== "undefined" && typeof navigator.clipboard?.readText === "function";

/** A read-only code with Copy and (where supported) Share buttons. */
function CodeBox(props: { code: string; label: string; share: () => ShareData; copyText?: string }) {
  const [copied, setCopied] = createSignal(false);
  let box: HTMLTextAreaElement | undefined;
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(props.copyText ?? props.code);
      setCopied(true);
      setTimeout(() => setCopied(false), 1800);
    } catch {
      // No clipboard access: select it so the player can copy by hand.
      box?.focus();
      box?.select();
    }
  };
  const share = async () => {
    try {
      await navigator.share(props.share());
    } catch {
      /* cancelled */
    }
  };
  return (
    <div class="code-box">
      <textarea
        ref={(el) => (box = el)}
        readonly
        rows={3}
        aria-label={props.label}
        value={props.code}
        onFocus={(e) => e.currentTarget.select()}
      />
      <div class="row">
        <Show when={canShare()}>
          <button type="button" class="primary grow" onClick={share}>
            Share…
          </button>
        </Show>
        <button type="button" class={["grow", { primary: !canShare() }]} onClick={copy}>
          {copied() ? "Copied!" : props.copyText ? "Copy link" : "Copy code"}
        </button>
      </div>
    </div>
  );
}

/** A box to paste a code into, with a Paste button where the browser allows it. */
function PasteBox(props: { value: string; onInput: (v: string) => void; placeholder: string; action: string; onSubmit: () => void }) {
  const paste = async () => {
    try {
      props.onInput((await navigator.clipboard.readText()).trim());
    } catch {
      /* permission denied: they can still paste by hand */
    }
  };
  return (
    <div class="code-box">
      <textarea
        rows={2}
        placeholder={props.placeholder}
        aria-label={props.placeholder}
        value={props.value}
        onInput={(e) => props.onInput(e.currentTarget.value)}
        spellcheck={false}
        autocomplete="off"
      />
      <div class="row">
        <Show when={canPaste()}>
          <button type="button" class="grow" onClick={paste}>
            Paste
          </button>
        </Show>
        <button type="button" class="primary grow" disabled={!props.value.trim()} onClick={() => props.onSubmit()}>
          {props.action}
        </button>
      </div>
    </div>
  );
}

function ModePicker(props: { value: Multi; onPick: (m: Multi) => void }) {
  return (
    <>
      <div class="seg" role="radiogroup" aria-label="Game mode">
        <For each={MODES}>
          {(m) => (
            <button
              type="button"
              role="radio"
              aria-checked={props.value === m.mode ? "true" : "false"}
              class={{ active: props.value === m.mode }}
              onClick={() => props.onPick(m.mode)}
            >
              {m.label}
            </button>
          )}
        </For>
      </div>
      <p class="muted small-text mode-text">{MODES.find((m) => m.mode === props.value)!.text}</p>
    </>
  );
}

export function Multiplayer() {
  const s = useContext(SessionContext);
  const [pick, setPick] = createSignal<Multi>("coop");
  const [joinCode, setJoinCode] = createSignal("");
  const [replyCode, setReplyCode] = createSignal("");
  let card: HTMLElement | undefined;

  // Opened from an invite link: fill in the code and bring this card into view.
  createEffect(
    () => s.incoming(),
    (code) => {
      if (!code) return;
      setJoinCode(code);
      requestAnimationFrame(() => card?.scrollIntoView({ behavior: "smooth", block: "center" }));
    },
  );

  const inviteLink = () => `${location.origin}${location.pathname}#join=${s.invite()}`;
  const busy = () => ["creating", "inviting", "replying", "connecting"].includes(s.status());

  return (
    <section class="card mp" ref={(el) => (card = el)} aria-labelledby="mp-title">
      <h2 id="mp-title">Play with a friend</h2>

      <Show when={s.status() === "idle" || s.status() === "error"}>
        <Show when={s.incoming()}>
          <p class="mp-callout">You've been invited to a game. Tap <strong>Join</strong> below to accept.</p>
        </Show>
        <ModePicker value={pick()} onPick={setPick} />
        <Show when={s.error()}>{(e) => <p class="error-text">{e()}</p>}</Show>
        <button type="button" class="primary wide" onClick={() => s.actions.host(pick())}>
          Create invite
        </button>
        <p class="divider">
          <span>or join a friend's game</span>
        </p>
        <PasteBox
          value={joinCode()}
          onInput={setJoinCode}
          placeholder="Paste an invite code or link"
          action="Join"
          onSubmit={() => s.actions.join(joinCode())}
        />
        <p class="muted small-text">
          No account or server: you connect directly. Swap codes over any chat app, then keep this page open while you
          wait.
        </p>
      </Show>

      <Show when={s.status() === "creating"}>
        <p class="waiting">
          <span class="spinner" aria-hidden="true" />
          {s.role() === "host" ? "Making your invite…" : "Making your reply…"}
        </p>
      </Show>

      <Show when={s.status() === "inviting" || (s.status() === "connecting" && s.role() === "host")}>
        <ol class="steps">
          <li>
            <strong>Send this invite to your friend.</strong> They can open the link, or paste it into Blend.
            <CodeBox
              code={s.invite()}
              label="Invite code"
              copyText={inviteLink()}
              share={() => ({ title: "Play Blend with me", text: "Join my Blend game:", url: inviteLink() })}
            />
          </li>
          <li>
            <strong>Paste the reply code they send back.</strong>
            <Show
              when={s.status() === "inviting"}
              fallback={
                <p class="waiting">
                  <span class="spinner" aria-hidden="true" />
                  Connecting…
                </p>
              }
            >
              <PasteBox
                value={replyCode()}
                onInput={setReplyCode}
                placeholder="Paste their reply code"
                action="Connect"
                onSubmit={() => s.actions.accept(replyCode())}
              />
            </Show>
          </li>
        </ol>
        <Show when={s.error()}>{(e) => <p class="error-text">{e()}</p>}</Show>
      </Show>

      <Show when={s.status() === "replying" || (s.status() === "connecting" && s.role() === "guest")}>
        <p>
          <strong>Send this reply code back to your friend.</strong>
        </p>
        <CodeBox
          code={s.reply()}
          label="Reply code"
          share={() => ({ title: "Blend reply code", text: s.reply() })}
        />
        <p class="waiting">
          <span class="spinner" aria-hidden="true" />
          Waiting for them to paste it. Keep this page open.
        </p>
      </Show>

      <Show when={s.status() === "connected"}>
        <p class="conn">
          <span class="dot" aria-hidden="true" />
          Connected · {s.role() === "host" ? "you're hosting" : "you joined"}
        </p>
        <Show
          when={s.role() === "host"}
          fallback={
            <p class="muted small-text">
              Playing <strong>{s.mode() === "coop" ? "co-op" : "versus"}</strong>. Your friend picks the puzzles.
            </p>
          }
        >
          <ModePicker value={s.mode()} onPick={(m) => s.actions.switchMode(m)} />
          <p class="muted small-text">Switching mode or using New puzzle starts a new round for both of you.</p>
        </Show>
      </Show>

      <Show when={s.status() === "closed"}>
        <p class="error-text">{s.notice()}</p>
        <button type="button" class="primary wide" onClick={() => s.actions.leave()}>
          Back to playing alone
        </button>
      </Show>

      <Show when={busy() || s.status() === "connected"}>
        <button type="button" class="wide" onClick={() => s.actions.leave()}>
          {s.status() === "connected" ? "Leave game" : "Cancel"}
        </button>
      </Show>
    </section>
  );
}

/** Above the board during a multiplayer game: who you're playing with and how they're doing. */
export function MatchBar() {
  const game = useContext(GameContext);
  const s = useContext(SessionContext);
  const total = () => game.puzzle().size * 3;
  const opp = () => s.opponent();
  const offline = () => s.status() !== "connected";
  return (
    <Show when={game.state.multi}>
      <div class={["match", { offline: offline() }]} role="status">
        <Show
          when={game.state.multi === "versus"}
          fallback={
            <span>
              🤝 <strong>Co-op</strong> · {offline() ? "disconnected" : "your friend's moves show up live"}
            </span>
          }
        >
          <span class="match-label">
            ⚔ <strong>Versus</strong>
          </span>
          <span class="match-opp">
            <Show
              when={opp()?.won}
              fallback={
                <>
                  <span class="bar" aria-hidden="true">
                    <span style={{ width: `${((opp()?.placed ?? 0) / total()) * 100}%` }} />
                  </span>
                  <span>
                    Friend {opp()?.placed ?? 0}/{total()}
                    <Show when={opp()?.hints}> · 💡{opp()!.hints}</Show>
                  </span>
                </>
              }
            >
              <span>Friend solved it in {formatTime(opp()!.time)}</span>
            </Show>
          </span>
        </Show>
        <Show when={s.result() === "won" && !game.state.showWin}>
          <strong class="match-result win">You won!</strong>
        </Show>
        <Show when={s.result() === "lost" && !game.state.won}>
          <strong class="match-result">Your friend finished first. Keep going!</strong>
        </Show>
      </div>
    </Show>
  );
}
