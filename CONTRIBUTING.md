# Contributing

```bash
pnpm install
pnpm check          # build, typecheck, lint, knip, test
pnpm test:browser   # the inspector and templates in Chromium; see AGENTS.md
```

[SPEC.md](./SPEC.md) is the design; read it before changing behavior, and
[AGENTS.md](./AGENTS.md) for the rules the code keeps.

- Every change comes with a test that fails without it. Break what the test
  claims to check and see it fail.
- Tests use real SQLite in a temp folder and injected clocks. They mock nothing
  of muster's own.
- Tests run on Linux, macOS and Windows. Build paths with `path.join` and
  temp folders under `os.tmpdir()`, never with a hard-coded `/`. A test that
  rests on what Windows lacks (a signal from another process, Unix file
  modes, `mkfifo`, a `#!/bin/sh` script run by its path) skips there with
  `it.skipIf(WINDOWS)` and a comment that says which.
- A change people will notice updates its page in `packages/muster/docs`.
  Releases are cut by hand: see "Releases" in [AGENTS.md](./AGENTS.md).
- One change per pull request, titled `<type>(<area>): <what it does>`.
