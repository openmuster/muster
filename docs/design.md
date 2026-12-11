# Design

muster has two web pages: the inspector (`mu inspect`, in
`packages/muster/src/inspect/app/`) and the docs site (`apps/docs`). This
page is for whoever changes either one. It says what they are going for and
the rules that keep them that way. It doesn't ship in the npm package.

## What it is going for

A terminal that you can click. The inspector is black, with text at two
strengths, hairlines between regions and no colour: what a row says reads in
the foreground ink, and what places it (a state, an ID, a time, a channel)
in the dim one. Nothing has a fill of its own but somewhere to type, the row
you are on, and the layers that float over the page (the thread pane, the
drawer). Lists sit straight on the page as rows, one line each, and a
narrower screen drops a row's labels, then its channel and ID, before it
cuts its text. A thread opens beside the list on a desktop, over it on a
tablet, and in place of it on a phone. The docs site wears the same black,
greys and hairlines, and stays dark only; the inspector also follows a
light system theme.

## Tokens

The values the two pages share are written once, in
`packages/muster/src/inspect/tokens.ts`: the colours, the corners, the curve
and the durations. The inspector's stylesheet (`app/style.ts`) interpolates
them; the docs site's root layout puts them in the page's head as
`--muster-<name>`, and `apps/docs/app/global.css` only uses the names.
`apps/docs/test/tokens.test.ts` fails if the site declares a shared token
with another value, or writes a time or a curve in a rule instead of a
token.

Each colour is for one thing:

| Token | For |
| --- | --- |
| `fg` | What a thing says: a row's text, a message, the current tab, the live dot, a state that needs someone |
| `dim` | What supports or places it: a state, an ID, a time, a count, a hint, a placeholder |
| `line` | Hairlines between regions, and the outline of a label or code |
| `panel` | Somewhere to type: an input or a select |
| `hover` | The row pointed at, the row whose thread is open, the current view in the sidebar |
| `ring` | Keyboard focus: a hairline inside what has it |
| `thumb`, `thumb-hover` | A scrollbar, the only one: thin, in the page's greys, with no track |

There is no third ink and no accent colour. Something that matters more is
in `fg` or in the strong weight, never in a colour of its own. A write not
yet confirmed is faded (`--faded`), and a control that can't be pressed is
dimmed (`--disabled`).

A task's state is a glyph and then its name, both in one ink: `○ ready`,
`● claimed`, `‖ blocked` and `✕ failed` in `fg`, since each needs someone,
and `◌ waiting`, `✓ completed` and `– canceled` in `dim`. The glyphs are
`GLYPH` in `app/store.ts`. Each is a text character that no browser paints
as an emoji, in a box of its own width (`--glyph-w`), so a glyph the font
lacks moves nothing. A screen reader skips the glyph and says the name. A
state never gets a colour or a weight of its own.

Sizes are steps of one spacing unit (`--spacing`, 4px), the way Tailwind's
scale is. Corners are small: `radius` (4px) on what you press or type in,
`radius-sm` (3px) on a label. Everything else the inspector names (sizes,
columns, layers) is in the `:root` of `app/style.ts`, and only there.

## Type

The docs site sets the interface and the prose in Geist Sans. Geist Mono is
for code, terminal output, commands and IDs: it says "this is machine
text", never "this is important".

The inspector is a view of machine text (states, IDs, channel paths,
labels), so it is all in the system monospace (`--font-mono`), at
`--text-sm` with `--text-xs` for what places a thing. Weight marks the one
name a region is about (the view's title, the open thread, the board) and
nothing else. On a touch screen an input is at least `--text-base` (16px),
so a phone doesn't zoom in when you type.

## Motion

Motion follows something you did, and is short:

- **`duration-fast` (120ms):** a colour change and a press. A press scales
  what you pressed to `--press`. A hover shows at once and fades out.
- **`duration` (180ms):** a layer that enters: the thread pane slides in
  from the side, the drawer from the left.
- **`ease-out`:** every curve. Nothing eases in.

Only `transform`, `opacity` and colours move, which the browser moves
without laying the page out again. Under `prefers-reduced-motion` the pane
only fades, the drawer and presses don't move, and the pulse of
`connecting` and `reconnecting` stops. The docs site's demo is data that is a function of time, so it shows
each scene finished to anyone who asked for less motion.

## Keys

Keys are for working through a list, one row after another (the tasks and
Activity), and for acting on the one task whose thread is open. Every other
list and form is clicked or tabbed through. The keys are Gmail's:

- **`j` and `k`, or `↓` and `↑`:** move to the next and previous row that
  opens. The row the keys are on has the focus, drawn as the open row is.
- **`Enter`:** opens the row's thread. The row does this itself, so a row
  reached by Tab opens the same way.
- **`Esc`:** closes what is on top: the list of keys, then the palette, then
  the dialog that connects an agent, then a question, then the drawer, then the thread. Closing a thread puts the focus back on the
  row it was opened from, so the next `j` carries on from there.
- **`?`:** shows every key, over the page. While it is open the page under
  it hears nothing.
- **`/`:** opens the palette, Gmail's search key, over the page as the list
  of keys is. It is a box you type in, so the page's keys are text there:
  `↓`, `↑`, Enter and `Esc` are the box's own, and `Esc` puts the focus back
  where it was. While it is open the page under it hears nothing, as under
  the list of keys. A row in the sidebar opens it too, for a screen with no
  key to press. Cmd-K is not bound, by the rule below.

Connecting an agent has no key: a **connect** button in a channel's header
opens a dialog over the page, as the palette is. Its keys are its own (Enter
makes the prompt, `Esc` closes it and puts the focus back on the button),
and the page under it hears nothing. The prompt it shows holds a token, so
it lives in the dialog's state alone, never in storage or the address, and
goes when the dialog closes.

With a task's thread open, one letter acts on that task, the way Gmail's act
on the open mail: `c` claims, `d` completes, `e` renews, `u` releases, `b`
blocks or unblocks, `a` goes to the box that answers it, `o` reopens, and
`!` and `#` fail and cancel. They are `ACTIONS` in `app/store.ts`. A key whose
action the task doesn't offer you does nothing, and is left to the browser.

An action that can't be taken back asks first, in place of the row of
actions, never in a dialog of the browser's: `fail #3?`, then the button that
does it, filled and with the focus, then `keep it`. Enter goes ahead, and
`Esc` or `keep it` puts the focus back where it was. Fail and cancel ask;
nothing else does.

Every key is a binding in one table in `app/main.tsx`, run by the one
listener in `app/keys.ts` (`useKeys`), and `?` draws that table, so a key
that is listed always works. Never add a listener of your own. Nothing runs
while you type in an input, a text area, a select or anything editable, and
nothing runs with Cmd, Ctrl or Alt held, which the browser keeps. The
browser suite drives each key.

## Nothing moves after it is drawn

The page is drawn before the board answers, and what arrives must not push
what is already on the screen. The browser suite records every layout shift
Chromium reports, on a desktop and on a phone, while the board loads and
when an error appears, and fails on any. It counts a shift right after a
key or a click too: something that appears because you pressed must still
not push the rest.

- **Something whose width depends on data reserves it.** The header says
  `connecting` until the board first answers, then `live`, and `reconnecting`
  only once it has lost a board it had. Each takes the room of
  `reconnecting`, the longest, from the first paint, and the word
  after its dot starts in one place. A copy button takes the room of
  `selected`, the longest word it says, and `copied` starts where `copy` did.
  The sidebar's count of open tasks keeps its room at zero and shows nothing,
  so the first task drawing it moves nothing.
- **Hairlines that meet run on as one.** The board's name in the sidebar is
  the height of the view's header, so the line under each is one line.
- **Something that appears over a list lies over it.** The error banner
  hangs under the header, over the top of the list, rather than being
  inserted above the tabs. A click takes it away.
- **A list that hasn't heard from the board draws placeholder rows.** Until
  the board's first answer, the tasks, a channel and Activity show three
  rows of dim dots, each a real row's height, where the real rows will be.
  They hold that room from the first paint but are drawn only after
  `PLACEHOLDER_DELAY` (300ms, in `app/style.ts`), so a board that answers at once flashes
  nothing. They don't move, nothing presses them, and a screen reader hears the list
  is busy (`aria-busy`). A list says it is empty only once it knows. A count
  that isn't known yet, such as the open tasks in the sidebar, isn't drawn.
- **A task's thread keeps one row for its actions,** one height whatever it
  holds: the actions you may take, a question, or `no actions`. On a narrow
  screen it scrolls sideways rather than wrapping. A new set of actions is
  drawn as a new row, not the old buttons moved along. What the board said
  to an action hangs under the row, over the thread, as the list's errors
  do. The holder's line is two lines from the first paint, so a claim
  arriving fills them.
- **A list's rows may grow downward.** Nothing in the list's region is
  under them; the composer is pinned below it.
- **A long task list lays out only the rows near the screen.** The rest are
  in the page, so find still finds them, but skipped (`content-visibility:
  auto`) at the size a drawn row takes, one line inside its padding, so
  scrolling to them moves nothing. The page reads at most 1,000 open tasks
  and the 1,000 last active. When a read leaves some out, the count ends in
  `+` and a line under the tab's list says some may be missing and how to
  list one channel's.
- **A layer slides or fades.** The thread pane, the drawer, the list of
  keys, the palette and the dialog that connects an agent move by `transform` and `opacity`, which aren't
  layout shifts. The palette's count is one line from the first paint, and
  its list grows downward: what the board's search finds is listed last, so
  it pushes nothing already there, and an answer to anything but what the
  box says now is dropped.

## What a screen reader hears

The page says in words what it shows by place, ink or glyph:

- **What changes under the view you are in is announced,** politely, by one
  live region for the board (`role="status"`) that is in the page, empty,
  from the first paint and drawn nowhere: a task that changes state or is new in the tasks
  and Activity, a new message in the channel you are reading, and a new
  reply in the open thread. What came with opening a view, and what this tab
  wrote, isn't announced. The open thread's task changing state is
  announced wherever you are, by whoever. Which change says what is
  `announcements` in `app/store.ts`. A refusal of an action is an alert,
  read out at once.
- **An action says its key:** each button has `aria-keyshortcuts`, and the
  row of actions is a group named for its task (`actions on #3`).
- **A list you work through with the keys is a listbox.** The tasks and
  Activity are each a `listbox` of `option` rows, and the row the keys are on
  is `aria-selected`. When they are on none, the task whose thread is open
  is. A copy button says `copied` in its own polite region.
- **The palette is a combobox:** its list is a `listbox`, the option the
  keys are on is its `aria-activedescendant` and is `aria-selected`, and the
  line under the box, how many it lists and whether the board is still
  being searched, is its own polite region.
- **Every box you type in has a name:** the composer's text area says what
  it writes (`new task`, `message #<channel>`, `reply in #<id>`), and the
  channel box is `channel`.

## Nothing a phone needs only on hover

A phone has no pointer to rest on anything, so a tooltip only adds to what
the page says. The rule, which the browser suite checks on a phone:

**What a `title` says is also shown whole where a tap reaches it.** That
is on the page, or in the thread pane that the element's row opens, in an
element that is drawn and that nothing cuts short. The test reads every
`title` in the tasks, a channel, Activity, the pane and the sidebar, taps
through to where its text should be, and fails on any it can't find whole.

So:

- **A row's exact time, who holds a task and its full labels** are in the
  pane the row opens: each message says who wrote it and the whole date, a
  task says who holds it and until when, and a label wraps rather than
  being cut short. The row keeps them as tooltips, as an extra.
- **Activity is a log, so it says the clock time** (the whole date before
  today) instead of "3m", and has no tooltip. On a narrow screen an event
  says who and when on a second line, so neither is cut short.
- **A task's pane always has its holder's lines,** `not held` until it is
  claimed, then who holds it, and its state with how long the lease has
  left, so a claim arriving fills the lines rather than pushing the text
  down.
- **A channel's name the sidebar cuts short** is whole in the header of the
  view it opens, on a second line if it must be.

Hover itself is only drawn for a fine pointer. Nothing is reached only by
hovering: no menu, button or detail appears on hover alone.

## Rules for adding to it

- A value is a token. A colour, a corner, a duration or a curve written in
  a rule is a missing token: add it to `tokens.ts` if both pages need it,
  or to the page's own `:root` if one does.
- A shared token changes in `tokens.ts` alone, and both pages follow.
- A list is rows. A row opens its thread in the pane; it never unfolds in
  place.
- Hover is only on a device with a fine pointer (`(hover: hover) and
  (pointer: fine)`), and on a touch screen whatever is pressed is at least
  `--tap` (40px) high.
- A page change runs `pnpm test:browser`, which drives the built inspector
  in Chromium at phone, tablet and desktop widths. Add to it what the change
  promises.
