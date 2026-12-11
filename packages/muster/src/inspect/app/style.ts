/**
 * The page's look. Every size, colour and time is named once, in `:root` or in the constants below, and
 * the rules use the names: spacing is a multiple of one step, the way Tailwind's scale is. The rules are
 * written for a phone first; wider screens add columns. The colours, corners and motion the docs site
 * shares are in `../tokens.ts`, the one place either page writes them.
 */
import { COLOURS, declarations, SHAPE } from '../tokens.ts'

/** Where the layout changes, in px. A media query can't read a CSS variable, so these live here. */
export const BP = { sm: 640, lg: 1024 } as const
/** How narrow the list gets before a row drops its labels, then its channel and ID. */
const ROWS = { labels: 900, where: 560 } as const
/** Icon sizes, in px, for lucide's `size`. */
export const ICON = 14
export const ICON_SMALL = 12
/** How long, in ms, a list waits for the board before it draws its placeholder rows. */
export const PLACEHOLDER_DELAY = 300

/** `n` steps of the spacing scale. */
const s = (n: number) => `calc(var(--spacing) * ${n})`
const hover = '@media (hover: hover) and (pointer: fine)'
const sm = `@media (min-width: ${BP.sm}px)`
const lg = `@media (min-width: ${BP.lg}px)`

export const STYLE = `
:root {
  ${declarations(COLOURS.dark)} ${declarations(SHAPE)}
  --scrim: rgb(0 0 0 / 0.6); --shade: rgb(0 0 0 / 0.5);
  --spacing: 4px; --hairline: 1px;
  --font-mono: ui-monospace, SFMono-Regular, Menlo, monospace;
  --text-xs: 12px; --text-sm: 13px; --text-base: 16px; --leading: 1.5; --weight-strong: 600;
  --radius-full: 999px;
  --header-h: 48px; --actions-h: 44px; --sidebar-w: 240px; --drawer-w: min(280px, 85vw); --pane-w: 420px;
  --scrollbar: 6px; --tap: 40px; --col-state: 100px; --glyph-w: 2ch; --col-event: 124px; --col-id: 44px; --col-does: 20ch; --text-min: 180px;
  --duration-pulse: 1.6s;
  --press: 0.97; --faded: 0.5; --disabled: 0.4;
  --z-banner: 5; --z-pane: 10; --z-scrim: 20; --z-drawer: 30; --z-keys: 40; --keys-w: 360px; --palette-w: 560px; --col-label: 4ch; --prompt-h: 240px;
  color-scheme: dark;
}
@media (prefers-color-scheme: light) { :root:not([data-theme="dark"]) { ${declarations(COLOURS.light)} --scrim: rgb(0 0 0 / 0.3); --shade: rgb(0 0 0 / 0.1); color-scheme: light; } }
* { box-sizing: border-box; }
html, body, #root { height: 100%; margin: 0; }
body { background: var(--bg); color: var(--fg); font: var(--text-sm)/var(--leading) var(--font-mono); cursor: default; -webkit-font-smoothing: antialiased; -webkit-tap-highlight-color: transparent; }
::selection { background: var(--fg); color: var(--bg); }
::placeholder { color: var(--dim); opacity: 1; }
a { color: inherit; text-decoration: none; }
:focus-visible { outline: var(--hairline) solid var(--ring); outline-offset: calc(var(--hairline) * -1); }

*::-webkit-scrollbar { width: var(--scrollbar); height: var(--scrollbar); }
*::-webkit-scrollbar-track, *::-webkit-scrollbar-corner { background: transparent; }
*::-webkit-scrollbar-thumb { background: var(--thumb); border-radius: var(--radius-sm); }
*::-webkit-scrollbar-thumb:hover { background: var(--thumb-hover); }
@supports not selector(::-webkit-scrollbar) { * { scrollbar-width: thin; scrollbar-color: var(--thumb) transparent; } }

.app { display: flex; height: 100%; height: 100dvh; }
aside { position: fixed; inset: 0 auto 0 0; z-index: var(--z-drawer); width: var(--drawer-w); background: var(--bg); border-right: var(--hairline) solid var(--line); display: flex; flex-direction: column; user-select: none; transform: translateX(-100%); visibility: hidden; transition: transform var(--duration) var(--ease-out), visibility 0s linear var(--duration); }
.app.menu aside { transform: none; visibility: visible; transition-delay: 0s; }
.scrim { position: fixed; inset: 0; z-index: var(--z-scrim); background: var(--scrim); opacity: 0; pointer-events: none; transition: opacity var(--duration) var(--ease-out); }
.app.menu .scrim { opacity: 1; pointer-events: auto; }
/* The board's name is the height of the view's header, so the hairline under it runs on under the header as one line. */
.board { height: var(--header-h); padding: 0 ${s(4)}; border-bottom: var(--hairline) solid var(--line); display: flex; flex-direction: column; justify-content: center; }
.board b { display: flex; align-items: center; gap: ${s(2)}; }
.board .mark { flex: none; }
.board span { color: var(--dim); font-size: var(--text-xs); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
nav { flex: 1; overflow: auto; padding: ${s(2)}; }
nav + nav { flex: none; overflow: visible; border-top: var(--hairline) solid var(--line); }
nav a { display: flex; align-items: center; gap: ${s(2)}; padding: ${s(1.5)} ${s(2)}; border-radius: var(--radius); white-space: nowrap; transition: background-color var(--duration-fast); }
nav a svg { flex: none; color: var(--dim); }
nav a.on { background: var(--hover); font-weight: var(--weight-strong); }
/* Asking to notify sits in the list as one more row, not as the page's one loud button. */
nav button.ask, nav button.find { display: flex; align-items: center; gap: ${s(2)}; width: 100%; margin: 0; padding: ${s(1.5)} ${s(2)}; border-radius: var(--radius); background: none; color: var(--dim); text-align: left; transition: background-color var(--duration-fast); }
nav button.ask svg, nav button.find svg { flex: none; }
nav a.on svg { color: var(--fg); }
nav a i { margin-left: auto; font-variant-numeric: tabular-nums; padding: 0 ${s(1.5)}; border: var(--hairline) solid var(--line); border-radius: var(--radius-full); font-style: normal; font-weight: normal; font-size: var(--text-xs); color: var(--dim); }
/* No open tasks: the count keeps its room, so the first task drawing it moves nothing, and says nothing. */
nav a i.none { visibility: hidden; }
nav .hint { margin: ${s(1)} ${s(2)}; font-size: var(--text-xs); color: var(--dim); overflow-wrap: anywhere; }
nav h6 { margin: ${s(3.5)} ${s(2)} ${s(1)}; font-size: var(--text-xs); font-weight: normal; color: var(--dim); }
nav h6.fold { margin-left: ${s(0.5)}; } nav h6.fold button { display: inline-flex; align-items: center; gap: ${s(1)}; padding: ${s(0.5)} ${s(1.5)}; border-radius: var(--radius); background: none; color: inherit; font: inherit; } nav h6.fold button[aria-expanded="false"] svg { transform: rotate(-90deg); }
/* A source failing needs someone: a dot in the foreground ink, as a failed task's state is. One that is off is faded. */
nav a.source .failing { flex: none; width: 6px; height: 6px; margin-left: ${s(1.5)}; border-radius: var(--radius-full); background: var(--fg); }
nav a.source.disabled { opacity: var(--faded); }
/* The row is flex, which drops a space between its parts: the channel after a source's name is set off by a margin. */
nav a.source .path .in { margin-left: ${s(1)}; }
nav h6.fold .failing-count { margin-left: ${s(1)}; color: var(--fg); font-size: var(--text-xs); text-transform: none; }
nav a.source .when, nav a.schedule .when { flex: none; margin-left: auto; padding-left: ${s(2)}; color: var(--dim); font-size: var(--text-xs); font-variant-numeric: tabular-nums; }
.path { display: flex; min-width: 0; }
.path .in { flex: 0 1000 auto; min-width: 0; overflow: hidden; text-overflow: ellipsis; color: var(--dim); }
.path .leaf { flex: 0 1 auto; min-width: 0; overflow: hidden; text-overflow: ellipsis; }
.as { padding: ${s(2.5)} ${s(4)}; border-top: var(--hairline) solid var(--line); color: var(--dim); display: flex; gap: ${s(2)}; align-items: center; }
.as input { flex: 1; min-width: 0; }

main { flex: 1; min-width: 0; display: flex; flex-direction: column; }
header { position: relative; display: flex; align-items: center; gap: ${s(3)}; flex: none; min-height: var(--header-h); padding: 0 ${s(4)}; border-bottom: var(--hairline) solid var(--line); user-select: none; }
/* A view's name is shown whole, on a second line if it must: the sidebar cuts a long channel short. */
header b { min-width: 0; padding-block: ${s(1)}; overflow-wrap: anywhere; font-weight: var(--weight-strong); }
/* What a view says beside its name gives way first: a short name is never broken mid-word to make room for it. */
header span { flex: 0 1000 auto; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; color: var(--dim); }
/* Wider than "● reconnecting" (14 characters) from the first paint, with room for a font a little
   wider than the ch, and the word after the dot always starts in one place: the word changing moves
   nothing. */
header em { flex: none; margin-left: auto; min-width: 16ch; font-style: normal; color: var(--dim); }
header em::before { content: "● "; }
header em.live::before { color: var(--fg); }
header em.down { animation: pulse var(--duration-pulse) ease-in-out infinite; }
@keyframes pulse { 50% { opacity: var(--faded); } }
.icon { flex: none; display: inline-flex; align-items: center; justify-content: center; width: ${s(6)}; height: ${s(6)}; margin: 0; padding: 0; border: none; border-radius: var(--radius); background: none; color: var(--dim); transition: transform var(--duration-fast) var(--ease-out), background-color var(--duration-fast); }
header a.icon { margin-left: auto; }
.tabs { display: flex; gap: ${s(5)}; padding: ${s(2.5)} ${s(4)} 0; border-bottom: var(--hairline) solid var(--line); overflow-x: auto; scrollbar-width: none; user-select: none; }
.tabs::-webkit-scrollbar { display: none; }
.tabs a { display: flex; align-items: center; padding-bottom: ${s(2)}; border-bottom: var(--hairline) solid transparent; color: var(--dim); white-space: nowrap; transition: color var(--duration-fast); }
.tabs a.on { color: var(--fg); border-bottom-color: var(--fg); }
.rows { flex: 1; overflow: auto; container-type: inline-size; }
.row { display: flex; align-items: center; gap: ${s(2.5)}; padding: ${s(2)} ${s(4)}; white-space: nowrap; overflow: hidden; }
.row, .thread { transition: background-color var(--duration-fast); }
/* A long list lays out and paints only the rows near the screen: the rest keep their place in the page and their
   words for find. The size given is a row's content, one line, inside its padding (and the taller row on a touch screen);
   each remembers its own size once drawn. */
.rows .row:not(.skeleton) { content-visibility: auto; contain-intrinsic-size: auto calc(1em * var(--leading)); }
.row.on, .thread.on, .row:focus-visible, .thread:focus-visible { background: var(--hover); }
.row code { flex: 0 1 auto; min-width: 0; overflow: hidden; text-overflow: ellipsis; }
.row .meta { flex: none; }
.row .state { width: var(--col-state); flex: none; color: var(--dim); }
.row.claimed .state, .row.ready .state { color: var(--fg); }
/* What needs someone is in the foreground ink too: a failed task, and a held one. */
.row.failed .state, .row.blocked .state { color: var(--fg); }
/* A state's glyph has a box of its own, one line high and the same width whatever character it is, so a
   glyph the font lacks, drawn from a fallback, moves neither the word after it nor the row. */
.glyph { display: inline-block; width: var(--glyph-w); height: calc(1em * var(--leading)); overflow: hidden; vertical-align: top; font-variant-emoji: text; }
.row.event .state { width: var(--col-event); overflow: hidden; text-overflow: ellipsis; }
.row .id { color: var(--dim); width: var(--col-id); flex: none; }
.row .text { overflow: hidden; text-overflow: ellipsis; flex: 0 1000 auto; min-width: var(--text-min); }
@container (max-width: ${ROWS.labels}px) { .row code { display: none; } }
@container (max-width: ${ROWS.where}px) {
  .row .meta.where, .row .id { display: none; } .row .text { min-width: 0; }
  /* An event says who and when on a line of its own, whole: Activity has no tooltip to fall back on. */
  .row.event { flex-wrap: wrap; } .row.event .text { flex: 1 1 0; } .row.event .grow { display: none; }
  .row.event .meta { flex: 1 0 100%; white-space: normal; overflow-wrap: anywhere; }
}
.grow { flex: 1; }
.meta { color: var(--dim); font-size: var(--text-xs); }
code { border: var(--hairline) solid var(--line); border-radius: var(--radius-sm); padding: 0 ${s(1)}; font: inherit; font-size: var(--text-xs); color: var(--dim); }
.thread { padding: ${s(2.5)} ${s(4)}; }
.thread .by, article .by { color: var(--dim); font-size: var(--text-xs); }
/* "agent" beside an agent's name: a label, outlined in the hairline, in the dim ink, never a colour (docs/design.md). */
.by .kind { border: var(--hairline) solid var(--line); border-radius: var(--radius-sm); color: var(--dim); white-space: nowrap; }
.text { white-space: pre-wrap; overflow-wrap: anywhere; user-select: text; cursor: text; }
.row .text { white-space: nowrap; cursor: default; }
/* A token shown by its whole ID, not a name: the board didn't settle it, or no one handle names it. */
.text .actor-id { color: var(--dim); }
.pending { opacity: var(--faded); }
/* Said to a screen reader and drawn nowhere: out of the page's flow, so what it says moves nothing. */
.sr { position: absolute; width: var(--hairline); height: var(--hairline); margin: 0; overflow: hidden; clip-path: inset(50%); white-space: nowrap; }
/* A list before the board's first answer: real rows of dim dots, still, that nothing can press. */
.skeleton, .skeleton .state, .skeleton .text, .skeleton .meta { color: var(--dim); pointer-events: none; user-select: none; }
/* Its rows hold their room from the first paint but are drawn only once the wait is long enough to notice: a board
   that answers at once shows no placeholder flashing past, and a slow one shows it, with nothing moving either way. */
.skeleton.later { visibility: hidden; }
.empty { color: var(--dim); padding: ${s(4)}; margin: 0; }
/* A board with no tasks yet: three commands to start with, in three columns (what it does, the command, its
   button), so the commands are one width and the buttons line up. */
.welcome { padding: ${s(4)}; }
.welcome p { margin: 0 0 ${s(3)}; color: var(--dim); }
.welcome ol { margin: 0; padding: 0; list-style: none; display: grid; grid-template-columns: var(--col-does) minmax(0, max-content) auto; gap: ${s(2)} ${s(3)}; align-items: center; }
.welcome li { display: grid; grid-column: 1 / -1; grid-template-columns: subgrid; align-items: center; }
.welcome .does { color: var(--dim); }
.welcome .command { min-width: 0; padding: ${s(1)} ${s(2)}; font-size: var(--text-sm); color: var(--fg); overflow-wrap: anywhere; user-select: all; cursor: text; }
/* As wide as "selected", the longest thing it says, from the first paint, and its word starts in one place: what it says moves nothing. */
/* The welcome's copy is a quiet button, an icon and its word with no outline, so it doesn't read as a box to type in. */
.welcome .copy { display: inline-flex; align-items: center; gap: ${s(1.5)}; border-color: transparent; transition: background-color var(--duration-fast), color var(--duration-fast), transform var(--duration-fast) var(--ease-out); }
.welcome .copy svg { flex: none; }
.welcome .copy, .connect .copy { flex: none; margin-left: 0; padding: ${s(1)} ${s(2)}; font-size: var(--text-xs); min-width: calc(8ch + ${s(4)} + var(--hairline) * 2); text-align: start; }
.welcome .copy { min-width: calc(8ch + ${s(5.5)} + ${ICON_SMALL}px + var(--hairline) * 2); }
/* On a narrow screen what a command does goes on a line of its own, above it. */
@container (max-width: ${ROWS.where}px) { .welcome ol { grid-template-columns: minmax(0, 1fr) auto; row-gap: ${s(3)}; } .welcome li { row-gap: ${s(1)}; } .welcome .does { grid-column: 1 / -1; } }
.error { margin: 0; padding: ${s(2)} ${s(4)}; border-bottom: var(--hairline) solid var(--line); transition: opacity var(--duration) var(--ease-out), transform var(--duration) var(--ease-out); }
/* What went wrong with a read or a write lies over the top of the list, hung under the header, rather
   than pushing the list down: nothing moves after it is drawn. A click takes it away. */
.error.banner { position: absolute; top: 100%; inset-inline: 0; z-index: var(--z-banner); margin-top: var(--hairline); background: var(--bg); user-select: text; }
/* Laid over the tabs so nothing moves when it comes, it is at least the tab row's height: its line on the row's line, and
   no tab's underline showing under it. The row: its top padding, a tab's line, its padding and underline, its border. */
header .error.banner { min-height: calc(${s(2.5)} + var(--text-sm) * var(--leading) + ${s(2)} + 2 * var(--hairline)); }
@starting-style { .error { opacity: 0; transform: translateY(calc(var(--spacing) * -1)); } }
.composer { border-top: var(--hairline) dashed var(--line); padding: ${s(2.5)} ${s(4)}; display: flex; flex-direction: column; gap: ${s(1.5)}; }
.composer:focus-within { border-top-style: solid; }
input, textarea { background: var(--panel); color: var(--fg); border: var(--hairline) solid var(--line); border-radius: var(--radius); padding: ${s(1.5)} ${s(2)}; font: inherit; cursor: text; transition: border-color var(--duration-fast); }
input:focus-visible, select:focus-visible { outline: none; border-color: var(--ring); }
input[type="checkbox"] { accent-color: var(--fg); cursor: default; }
textarea { resize: none; border: none; background: none; padding: ${s(1)} 0; outline: none; }
.bar { display: flex; align-items: center; gap: ${s(3)}; color: var(--dim); font-size: var(--text-xs); user-select: none; }
.bar.wrap { flex-wrap: wrap; }
/* A request's permissions stay one group on one line, and its expiry is never split from its AM or PM. */
.bar .perms { display: inline-flex; gap: ${s(3)}; white-space: nowrap; }
.by .until { white-space: nowrap; }
/* A hint is one line whatever the buttons beside it, so a box that answers is the height of one that replies. */
.bar .hint { display: none; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
button.quiet { margin-left: 0; background: none; color: var(--dim); border: var(--hairline) solid var(--line); }
select { background: var(--panel); color: var(--fg); border: var(--hairline) solid var(--line); border-radius: var(--radius); padding: ${s(1.5)}; font: inherit; transition: border-color var(--duration-fast); }
button { flex: none; margin-left: auto; background: var(--fg); color: var(--bg); border: none; border-radius: var(--radius-sm); padding: ${s(1.5)} ${s(3)}; font: inherit; white-space: nowrap; cursor: default; transition: transform var(--duration-fast) var(--ease-out); }
button:active:not(:disabled), .icon:active { transform: scale(var(--press)); }
button:disabled { opacity: var(--disabled); }
.pane { position: fixed; inset: 0; z-index: var(--z-pane); background: var(--bg); display: flex; flex-direction: column; transition: opacity var(--duration) var(--ease-out), transform var(--duration) var(--ease-out); }
@starting-style { .pane { opacity: 0; transform: translateX(${s(3)}); } }
.messages { flex: 1; overflow: auto; }
/* What you may do to the task the thread is: one row, one height whatever it holds (actions, a question,
   or nothing to do), that scrolls sideways on a narrow screen rather than growing. What the board said
   to an action hangs under it, over the thread, as the list's errors do. */
.act { position: relative; flex: none; border-bottom: var(--hairline) solid var(--line); }
.actions { display: flex; align-items: center; gap: ${s(2)}; height: var(--actions-h); padding: 0 ${s(4)}; overflow-x: auto; scrollbar-width: none; white-space: nowrap; outline: none; }
.actions::-webkit-scrollbar { display: none; }
.actions button { margin-left: 0; padding: ${s(1)} ${s(2.5)}; }
.actions .none, .actions .ask { color: var(--dim); }
.holder > div { min-height: calc(1em * var(--leading)); }
/* The list of every key, from ?: over everything, the page dimmed under it. */
.veil { position: fixed; inset: 0; z-index: var(--z-keys); background: var(--scrim); }
.keys { position: fixed; z-index: var(--z-keys); top: ${s(16)}; left: 50%; translate: -50% 0; width: min(var(--keys-w), calc(100% - ${s(8)})); background: var(--bg); border: var(--hairline) solid var(--line); border-radius: var(--radius); outline: none; transition: opacity var(--duration) var(--ease-out); }
@starting-style { .keys { opacity: 0; } }
.keys header { padding: ${s(1)} ${s(4)}; }
.keys header .icon { margin-left: auto; }
.keys dl { display: grid; grid-template-columns: max-content 1fr; gap: ${s(2)} ${s(4)}; margin: 0; padding: ${s(3)} ${s(4)} ${s(4)}; }
.keys dl div { display: contents; }
.keys dd { margin: 0; color: var(--dim); }
/* The palette, from /: over everything like the list of keys, a box to type in, then one line that says how
   many it lists, then the list, which grows downward and scrolls. */
.palette { position: fixed; z-index: var(--z-keys); top: ${s(16)}; left: 50%; translate: -50% 0; width: min(var(--palette-w), calc(100% - ${s(8)})); max-height: calc(100dvh - ${s(32)}); display: flex; flex-direction: column; background: var(--bg); border: var(--hairline) solid var(--line); border-radius: var(--radius); transition: opacity var(--duration) var(--ease-out); }
@starting-style { .palette { opacity: 0; } }
.palette input { margin: ${s(3)} ${s(3)} 0; }
.palette .count { margin: 0; padding: ${s(1.5)} ${s(4)}; color: var(--dim); font-size: var(--text-xs); border-bottom: var(--hairline) solid var(--line); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.palette .list { overflow: auto; padding: ${s(1)} 0; }
.palette [role="option"] { display: flex; align-items: center; gap: ${s(3)}; padding: ${s(1.5)} ${s(4)}; white-space: nowrap; transition: background-color var(--duration-fast); }
.palette [role="option"].on { background: var(--hover); }
.palette [role="option"] .text { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; }
.palette [role="option"] .meta { flex: none; }
/* Connecting an agent, from a channel's header: over everything like the palette, a name and a URL, then the
   prompt to paste, read-only, with what to do with it under it. */
header .connect-open { display: flex; align-items: center; gap: ${s(1.5)}; padding: ${s(1)} ${s(2)}; font-size: var(--text-xs); }
.connect { position: fixed; z-index: var(--z-keys); top: ${s(16)}; left: 50%; translate: -50% 0; width: min(var(--palette-w), calc(100% - ${s(8)})); max-height: calc(100dvh - ${s(32)}); overflow: auto; background: var(--bg); border: var(--hairline) solid var(--line); border-radius: var(--radius); transition: opacity var(--duration) var(--ease-out); }
@starting-style { .connect { opacity: 0; } }
.connect header { padding: ${s(1)} ${s(4)}; }
.connect header .icon { margin-left: auto; }
.connect .body { display: flex; flex-direction: column; gap: ${s(3)}; padding: ${s(3)} ${s(4)} ${s(4)}; }
.connect label { display: flex; align-items: center; gap: ${s(3)}; color: var(--dim); }
.connect label span { flex: none; width: var(--col-label); }
.connect label input { flex: 1; min-width: 0; }
.connect .meta { margin: 0; }
.connect textarea.prompt { height: var(--prompt-h); padding: ${s(2)}; border: var(--hairline) solid var(--line); border-radius: var(--radius); font-size: var(--text-xs); white-space: pre; overflow: auto; cursor: text; }
.connect textarea.prompt:focus-visible { border-color: var(--ring); }
.connect .bar .hint { flex: 1; }
.connect .said { margin: 0; padding: ${s(2.5)} ${s(4)}; border-top: var(--hairline) solid var(--line); overflow-wrap: anywhere; user-select: text; }
kbd { border: var(--hairline) solid var(--line); border-radius: var(--radius-sm); padding: 0 ${s(1)}; font: inherit; }
article { padding: ${s(2.5)} ${s(4)}; }
.labels { display: flex; gap: ${s(1.5)}; align-items: center; margin-top: ${s(1)}; color: var(--dim); flex-wrap: wrap; }
/* In the pane a label is shown whole: a long value wraps. A row cuts it short, whole in its tooltip. */
.labels code { min-width: 0; max-width: 100%; overflow-wrap: anywhere; }
/* A run's transcript: under the thread, collapsed, in the dim ink until opened. Its lines wrap, so nothing scrolls sideways. */
.transcript { padding: ${s(2.5)} ${s(4)}; border-top: var(--hairline) solid var(--line); color: var(--dim); font-size: var(--text-xs); }
.transcript summary { cursor: pointer; overflow-wrap: anywhere; }
.transcript .note { margin: ${s(2)} 0 0; }
.transcript pre { margin: ${s(1)} 0 0; font: inherit; color: var(--fg); white-space: pre-wrap; overflow-wrap: anywhere; }

${hover} { nav a:hover, nav button.ask:hover, nav button.find:hover, .row:hover, .thread:hover, .icon:hover, .welcome .copy:hover { background: var(--hover); transition-duration: 0s; } .welcome .copy:hover { color: var(--fg); } .tabs a:hover { color: var(--fg); } }
@media (pointer: coarse) { nav a, nav button.ask, nav button.find, .tabs a, .row, .welcome .copy, .actions button, .palette [role="option"], .transcript summary, header .connect-open, .connect button { min-height: var(--tap); } :root { --actions-h: calc(var(--tap) + ${s(2)}); } .icon { width: var(--tap); height: var(--tap); } input, textarea, select, .connect textarea.prompt { font-size: var(--text-base); } }
${sm} {
  aside { position: static; width: var(--sidebar-w); flex: none; transform: none; visibility: visible; transition: none; }
  .scrim, .burger { display: none; }
  .bar .hint { display: inline; }
  .pane { inset: 0 0 0 auto; width: min(var(--pane-w), 100%); border-left: var(--hairline) solid var(--line); box-shadow: ${s(-4)} 0 ${s(8)} var(--shade); }
}
${lg} { .pane { position: static; flex: none; width: var(--pane-w); box-shadow: none; } }
/* Two screens side by side, with a hinge between: the board on the left one, the thread on the right. */
@media (horizontal-viewport-segments: 2) {
  .app { max-width: env(viewport-segment-right 0 0, 100%); }
  .pane { position: fixed; inset: 0 0 0 env(viewport-segment-left 1 0, auto); width: auto; box-shadow: none; }
}
@media (prefers-reduced-motion: reduce) {
  .pane, .error { transition-property: opacity; }
  aside { transition: none; }
  header em.down { animation: none; }
  button:active:not(:disabled), .icon:active { transform: none; }
}
`
