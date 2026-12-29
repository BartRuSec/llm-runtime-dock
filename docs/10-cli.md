# Command-line interface

Every `lrd` command, what it talks to, and how it behaves when the thing it
needs is missing.

---

## CLI

The binary is `lrd` ([§4](02-architecture.md#monorepo)).

```text
lrd serve
lrd status
lrd probe [runtime]
lrd apply <agent>
lrd doctor
lrd key generate
lrd models
lrd runtimes
lrd switch <model>
lrd logs <runtime>
lrd command <model>
```

Global options, accepted by every command:

```text
--config <path>   explicit configuration file ([§12](05-configuration.md#configuration))
--json            machine-readable output
--no-color        never colourise output
```

Commands that talk to a running gateway also accept `--endpoint <url>`, defaulting to the configured `server.host:port`.

#### Colour

Output is colourised only when this run owns the terminal. Colour is off under
`--no-color`, under a non-empty `NO_COLOR`, under `--json`, on `TERM=dumb`, and
whenever stdout is not a TTY — a pipe, a file, CI. `FORCE_COLOR` turns it back
on where there is no terminal to detect (`0`, `false` and `off` mean off);
`NO_COLOR` still wins over it, because the documented way to refuse colour must
not be defeated by an environment that happens to set both.

Colour is decoration and nothing else: strip the escape sequences and the bytes
are what the same command prints without them. `--json` is never colourised, so
its output stays byte-clean for a parser.

#### `serve`

Start the gateway. This is what a global install exists for.

`--host` and `--port` override the configured bind address.

`--idle-unload <duration>` overrides `server.idle_unload`
([§29](03-lifecycle.md#memory--resource-policy)) for one run: how long the
gateway may sit with nothing to do before it releases the model it is holding.
Any spelling the config file takes works here — `--idle-unload 90s`,
`--idle-unload 1h`, `--idle-unload 0` to switch it off.

`--debug` captures every proxied request and response to an NDJSON file, and `--debug-dir <path>` says where (default: a `llm-runtime-dock` subdirectory of the system temp directory). `LRD_DEBUG` and `LRD_DEBUG_DIR` do the same from the environment; `LRD_DEBUG=0`, `false` or `off` mean off, so the documented way to disable it does not accidentally enable it.

The capture is described in [§14](06-gateway-api.md#gateway-api). It holds whole conversations, so `serve --debug` prints the file's path and a warning to stderr on every run.

`serve` announces itself as `lrd <version>` on stderr before anything else, so a
report from a global install says which binary answered. What it started is then
one aligned block on stdout, in the same shape `status` uses:

```text
config:   ~/.config/llm-runtime-dock/config.yaml
endpoint: http://127.0.0.1:8787
auth:     required (env LRD_API_KEY)
models:   coding-quality, coding-fast
idle:     1h then unload
```

The `auth:` row says `none` when no key is configured (the default on a
loopback bind), names its source (`required (file)` / `required (env NAME)`),
and appends `, default` when it came from `LRD_API_KEY` rather than an
explicit `server.auth` ([§28](01-overview.md#security)). A non-loopback bind
with no key configured logs a warning here rather than refusing to start —
`doctor` reports the same condition.

The `idle:` row is there because that behaviour is on by default and frees a
model without being asked. `off` when the window is zero.

`serve` is the one command that prints its own `config:` row rather than the
loose breadcrumb every other command emits, so the path is not reported twice.

Under `--json` both streams stay machine-readable — stdout carries nothing but
the JSON surface and stderr nothing but JSON log lines — so the banner and this
block are skipped there.

##### Stopping it

`SIGINT`, `SIGTERM` and `SIGHUP` all shut the gateway down and release every
loaded model, `keep_resident` entries included ([§8](03-lifecycle.md#lifecycle)).
`SIGHUP` matters as much as the other two: closing the terminal sends it, and
neither macOS nor Linux kills a child when its parent dies, so without it every
runtime the gateway started would be left holding the GPU.

The wait for in-flight requests is **bounded**. `server.close()` alone resolves
only once every connection has ended, and a streaming response never ends on its
own — a shutdown during one would hang forever and never reach the release step.
So idle keep-alive sockets are dropped at once, active ones get a short grace,
which is a **ceiling and not a fixed wait** — the release runs the moment the
last request finishes, so an idle gateway stops immediately and a two-second
response costs two seconds, not ten. Only a request still running when the grace
expires is cut off, and its socket destroyed. This is not the scheduler's drain timeout
([§24](03-lifecycle.md#scheduler)): draining exists so a _switch_ never cuts off
a client that will still be there afterwards, whereas here the process is going
away regardless and waiting longer only delays freeing memory.

A second signal exits immediately and says so, rather than leaving a hard kill
as the only way out — that path releases nothing, and whatever is loaded stays
loaded.

#### `status`

Ask a running gateway what it is doing, via `GET /status` ([§14](06-gateway-api.md#gateway-api)):

```text
gateway:  running at http://127.0.0.1:8787
config:   ~/.config/llm-runtime-dock/config.yaml
resident: coding-quality (mtplx, spawned)
model:    Qwen3.8-27B
release:  stop_server
state:    ready
queue:    0
```

The `config:` row is the path the _gateway_ reported, so `status` — like
`serve` — prints it in place of the breadcrumb rather than after it.

With nothing resident, a `released:` row says why, when anything has been
released this session:

```text
resident: none
released: coding-quality (idle, stop_server)
queue:    0
```

`resident: none` on its own cannot tell a gateway that has served nothing yet
apart from one whose idle window expired overnight
([§29](03-lifecycle.md#memory--resource-policy)).

If no gateway answers, say so plainly and exit non-zero:

```text
gateway not running at http://127.0.0.1:8787
```

Never a stack trace from a refused connection. `status` is what people run _because_ something looks wrong, so it has to behave well when everything is wrong.

When the gateway requires an API key ([§28](01-overview.md#security)), `status`,
`usage` and `switch` send it themselves — resolved the same way `serve` resolves it,
from `server.auth` or `LRD_API_KEY` — so a properly configured gateway needs no
extra flag on either command. A 401 is reported with a hint pointing at
`server.auth`/`LRD_API_KEY`, distinct from "gateway not running."

#### `usage`

Report what the gateway has served, via `GET /usage` ([§14](06-gateway-api.md#gateway-api)). It is a separate command from `status` on purpose: `status` is state, `usage` is a tally.

```text
since: 2026-10-07T08:00:00.000Z

model           requests  input  output
coding-quality  12        48210  9320
```

One row per entry that has answered something, counted since the gateway started — current usage, not history; a restart resets it, and `since` says when counting began. `input` counts every prompt token served, so `cached` is the part of it a prompt cache answered. The `cached`, `no usage` and `failed` columns appear only when some row has a non-zero count, and a `total` row when more than one model is listed. With nothing answered yet it says so. `--json` prints the endpoint's body unchanged: `{ since, models: { <id>: { requests, input, output, cached, noUsage, failed } } }`.

Like `status`, it needs a running gateway on loopback, sends the API key itself, and says plainly when none answers.

#### `probe`

Ask the backends themselves what they serve ([§22](07-discovery.md#runtime-discovery)). This needs no gateway and no configuration — it is how a configuration gets written in the first place.

```bash
lrd probe                                              # every declared runtime, plus every adapter none covers
lrd probe mtplx                                        # one runtime, or every runtime of one adapter
lrd probe mtplx --port=8001                            # one target, explicit port
lrd probe mtplx --url=http://127.0.0.1:8000 --save     # ...and write it to the config
lrd probe --interactive                                # ask what to probe, then offer to save
lrd probe mtplx --run                                  # start it with no model if it is down, then probe again
```

The argument names a declared runtime, or an adapter — in which case every
declared runtime of that adapter is probed, or the adapter's own default target
when none is declared yet.

A runtime with `discovery: false` ([§22](07-discovery.md#runtime-discovery)) is
left out of both the bare sweep and the adapter fan-out, and one muted line names
what was skipped. Naming it directly probes it anyway; that is the only override.

Options:

```text
--url <url>          endpoint to probe instead of the runtime's or adapter's default
--host <host>        override the host for a single probe target
--port <port>        override the port for a single probe target
--api-key-env <VAR>  credential for runtimes that require one ([§22](07-discovery.md#runtime-discovery))
--interactive        ask per runtime what to probe, then offer to save
--run                start a backend the probe found down, without loading a model, then probe again (`--start` is an alias) ([§22](07-discovery.md#runtime-discovery))
--save               refresh this runtime's entries from what was found ([§22](07-discovery.md#runtime-discovery))
--dry-run            with --save: print the resulting configuration and any
                     name conflicts, write nothing
--force              with --save: remove configured models the probe did not
                     find, without asking
```

`--url`, `--host` and `--port` apply to a single probe target, so a sweep over
several runtimes has to name one first. The precedence between them and the
configured endpoint is stated once, in [§22](07-discovery.md#runtime-discovery).

`discovery` is accepted as an alias for `probe`.

Without `--save`, `probe` prints and exits. With it, the target path is printed, the previous configuration is backed up, this runtime's entries are refreshed from what was found, and every other runtime's entries are left alone. A model that already belongs to another runtime is reported as `left on <runtime>` and not touched; one that nothing owns and several runtimes of a single adapter offer is asked about on a terminal, and otherwise left unwritten ([§22](07-discovery.md#runtime-discovery)). Refreshed means the five fields discovery writes — `adapter`, `host` and `port` on the declared runtime, `runtime` and `backend_model` on the model — and nothing else: options, auth and comments on an entry survive a re-probe ([§22](07-discovery.md#runtime-discovery)).

A configured model the probe did not find is reported, not deleted. `probe --save` asks about those in one list with nothing pre-selected, so enter keeps them all; `--force` removes them unasked. When there is no terminal to ask on — `--json`, a pipe, CI — they are kept and named, and the command still succeeds. `--force` without `--save` is an error rather than a flag that did nothing.

`probe` and `status` answer different questions from different sources: `probe` asks the backends what exists, `status` asks the gateway what is resident. Their output should not look interchangeable.

#### `apply`

Write the gateway into a coding agent's own configuration ([§23](08-agents.md#agent-integrations)), so the agent can reach what the dock exposes without anyone editing JSON by hand.

```bash
lrd apply opencode
lrd apply claude
lrd apply codex
lrd apply --all                       # every agent named in agents:
lrd apply claude --opus coding-fast   # override the configured mapping
lrd apply codex --dry-run             # print the resulting file, write nothing
```

Options:

```text
--all         apply to every agent present in the agents: section
--dry-run     print the resulting configuration, write nothing
```

Role overrides are per agent: `--opus`, `--sonnet`, `--haiku` for Claude Code, `--model` for Codex and OpenCode. They override the `agents:` mapping for one run without changing it.

Apply prints the file it is about to write, backs up the previous version, and merges — never replaces ([§23](08-agents.md#agent-integrations)).

An agent the configuration does not mention is not an error. For OpenCode the
provider block is written and the existing default model is left alone; for
Claude Code and Codex, whose configuration is meaningless without a model, the
command asks, offering the logical model ids from `models:`.

`--all` keeps its narrower meaning: **every agent named in `agents:`**, and
nothing else. An agent the configuration does not mention has to be named
explicitly — `lrd apply opencode` — so that `--all` stays a predictable,
non-interactive operation over what the file already declares, rather than
something that walks every registered agent and asks about each one.

Asking needs a terminal on both ends. Under `--json`, in a pipeline or in CI
there is nothing to ask, so the command fails with `CONFIG_INVALID` and the hint
to add an `agents:` block — it never blocks on a prompt nobody can answer.

Once a gateway key is configured ([§28](01-overview.md#security)), apply wires
it into the one client-facing credential slot each agent format has,
superseding the per-model upstream forwarding that slot otherwise carries:
OpenCode and Codex get an environment-variable reference (`{env:VAR}` /
`env_key`), Claude Code gets the resolved value written literally — its
`settings.json` has no reference syntax. A key with no variable name (one
generated into a file, `lrd key generate` with no `--env`) cannot be expressed
as Codex's `env_key`; apply refuses with `AGENT_SECRET_UNSUPPORTED` and a hint
to use `--env` instead.

#### `key generate`

Generate the gateway's own inbound API key ([§28](01-overview.md#security)) and
wire `server.auth` to it, in place — the same merge-and-backup contract every
other config-writing command follows.

```bash
lrd key generate                  # writes server.auth.api_key_file, plus a secret file next to the config
lrd key generate --env            # prints the key, writes server.auth.api_key_env: LRD_API_KEY
lrd key generate --env MY_VAR     # same, with a chosen variable name
lrd key generate --force          # replace an already-configured server.auth
lrd key generate --dry-run        # print the result, write nothing
```

The key is printed exactly once, on stdout — it is never written back to the
YAML file and cannot be recovered afterward. `--env` mode never touches disk
for the secret itself; the printed line (`export NAME=value` on Linux/macOS,
`$env:NAME = "value"`/`set NAME=value` on Windows, chosen by the platform
`lrd` runs on) is what a Docker, Compose or systemd deployment injects as its
own environment instead.

Refuses, without `--force`, to replace a `server.auth` that is already
configured — the same `--force`-gates-replacement convention `probe --save`
uses for configured models.

#### `doctor`

Validate:

- config, and report which file was loaded;
- `server.auth` ([§28](01-overview.md#security)): an explicit source that fails
  to resolve is an error; a non-loopback bind with no key at all is a warning;
- adapters;
- executable availability;
- runtime configuration;
- adapter options against each adapter's schema, in the section each belongs to;
- absence of reserved arguments in `options` and `extra_args`;
- declared runtimes no model names;
- pinned models that would block the resident slot;
- every `agents:` role against `models:` and against the runtime's supported surfaces;
- whether each configured agent is installed and its config file readable;
- endpoint connectivity where applicable.

#### `models`

Show configured logical model ids with their runtime, backend model and state.

#### `runtimes`

Show the declared `runtimes:` section: each runtime's adapter, endpoint, the
models that name it, how it frees the resident slot, and its state. A runtime no
model names is listed too — it is legal, and is what `probe --save` writes first.

#### `switch`

Make a logical model id resident, through `POST /switch` ([§14](06-gateway-api.md#gateway-api)). Requires a running gateway and fails the same way `status` does when there is none.

#### `logs`

Show or follow runtime process logs where available.

#### `command`

`lrd command <model>` prints the exact command(s) `lrd` would run to start a
model — binary, argv, `cwd`, and the environment the gateway adds — and runs none
of them. It reads the configuration and asks the adapter's optional
`launchPlan`; it does not contact a gateway or a runtime, so it works with
nothing running. Each command step is printed as a paste-ready POSIX line
(`env` assignments first, arguments quoted); a `note` step names something that
is not a command, such as a model loaded over HTTP. With `--json` the output is
`{ model, adapter, steps }`.

`env` lists only what the gateway sets (`env:`, `env_file:` and adapter
variables), never the inherited process environment. Values of names containing
`key`, `token`, `secret`, `passw` or `cred`, and of the configured `api_key_env`, are
printed as `***`. An unknown model, or an adapter without `launchPlan`, is a
`CONFIG_INVALID` error.

#### Shared code

The CLI is a client, not a second implementation. `serve`, `doctor` and `probe` call the same core services the gateway uses; `status`, `usage` and `switch` are HTTP clients of a running gateway. No orchestration logic lives in command handlers.
