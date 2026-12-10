import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
// The suite runs the same on any machine: nothing from the shell that started it reaches muster's code.
// A developer with MUSTER_PROFILE exported would otherwise run every test as that profile.
// MUSTER_BACKEND stays: it is how the suite is asked to run against `mu serve` instead of the file.
for (const name of Object.keys(process.env)) if (name.startsWith('MUSTER_') && name !== 'MUSTER_BACKEND') delete process.env[name]
// Nor what an agent's shell sets to say it runs there, which mu reads as a client claim (src/config/clients.ts).
for (const name of ['CLAUDECODE', 'GEMINI_CLI']) delete process.env[name]
// Nor does any reach this user's own config: a board on disk keeps its signing key there, made the first time it is needed.
process.env.MUSTER_CONFIG = mkdtempSync(join(tmpdir(), 'muster-config-'))
process.env.TZ = 'UTC'
process.env.LANG = 'en_US.UTF-8'
delete process.env.LC_ALL
