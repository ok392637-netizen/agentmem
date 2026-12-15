# agentmem

**English** | [简体中文](README.zh-CN.md)

One local memory shared by several coding agents: a pitfall one agent ran into can be found by the others next time;
who has been working in which directory, which agent changed which file, and where a repo was left off are all one query away.

Works with Claude Code (`claude`), Codex (`codex`), the terminal agent for DeepSeek models (`dsh`), Antigravity (`antigravity`), OpenCode (`opencode`), and Kimi Code (`kimi`).
The memory store lives on your machine in `~/.agentmem`: the source of truth is plain JSONL you can `cat`, and the index is a SQLite file you can delete and rebuild. **No server, no cloud sync.**
Note: if you turn on auto-memory, session excerpts are sent to the models you configure in `scribes.json` (the Claude / Codex CLIs, or the DeepSeek / Kimi APIs) to be judged and reviewed — that step leaves your machine and needs the corresponding account or API key.

![memo ui: the local web interface](docs/ui-desktop.png)

## What it does

| | How | In one line |
|---|---|---|
| Shared knowledge | `memo add` / `memo recall` | Anything one agent writes, the others can retrieve; lexical + semantic first-stage retrieval, then a cross-encoder rerank |
| Auto-memory | Hooks at session end (Claude) / after every reply (Codex, dsh, Antigravity) + SQLite WAL transcript reader (OpenCode) | Finds experience worth keeping in session transcripts and has a model **from a different vendor** review it; only approved items get in |
| Recall before a prompt | Prompt-submit hook | On the first real prompt of a session (12+ characters), injects at most 2 of the most relevant memories; when the prompt says "continue / last time / next step", attaches the repo's handoff notes |
| Collision warning | `memo who` | Who used `memo` in the last 15 minutes and in which directory; warns when directories are the same or nested (it does not watch the file system) |
| Attribution | Built into every record | Every memory knows who wrote it; writing from the CLI has no default identity |
| Edit history | `memo history` | Which agent changed a file, when, in the context of which request, and with which tool |
| Repo handoffs | `memo recall --facts` | Where a repo was left off: what got done, what is unfinished, what comes next |
| Web UI | `memo ui` | Local-only 3-pane workbench with Light/Dark themes and keyboard navigation: browse / search / edit memories, review candidates, see handoffs and edit history |

> **About this repo**: this is the multi-agent memory layer on the author's own machine, built for the author's own needs and **tested only on Windows 11** — "this machine" and "measured" below refer to that machine.
> The Linux locks are unverified, and on macOS scribe / review refuse to run (see "Known limits").
> The acceptance scripts use Windows-specific things such as WMI and junctions; `acceptance-core.mjs` uses a temporary synthetic legacy database by default, and `AGENTMEM_LEGACY_DB` points it at a read-only source database instead.
> The recall benchmarks run against the author's private memory store and are excluded from the current open-source tree. So the repo reads best as a design reference: choosing a source of truth, measured retrieval trade-offs, and how auto-memory achieves "exactly once".
> Issues found in pre-release reviews that did not block the release are listed in [docs/known-issues.md](docs/known-issues.md). The design documents under `docs/` are in Chinese. MIT licensed.

## Install

Node.js 24 is recommended: only 24.15 has been tested, and the code uses APIs that first appeared in Node 22, so anything older will not work.

```bash
git clone https://github.com/ok392637-netizen/agentmem.git ~/dev/agentmem   # any directory works
cd ~/dev/agentmem
npm install
npm link          # puts the memo command on PATH (npm's global bin directory must be on PATH)
```

The first search downloads the embedding model `Xenova/multilingual-e5-small` from Hugging Face; `Xenova/bge-reranker-base` is downloaded the first time a rerank is needed (both q8-quantized,
about 410 MB together on the author's machine). They go into `model-cache` under the data directory; set `AGENTMEM_MODEL_CACHE` to put them elsewhere.

## Identity (configure this first)

Each agent uses its own name. Write operations such as `memo add` / `forget` have **no default** and refuse to run without an identity — wrong attribution is worse than none.
(There are only three fallbacks: `memo ui` records as `human`; the two hooks count as `claude` when run without `--agent` — this does not affect attribution, because auto-memory files each item under whichever agent's transcript it came from.)

| Agent | How |
|---|---|
| **claude** | `~/.claude/settings.json` → `env.AGENTMEM_AGENT = "claude"` |
| **codex** | `~/.codex/config.toml` → under `[shell_environment_policy.set]`, `AGENTMEM_AGENT = "codex"` |
| **antigravity** | Pass `--agent antigravity` (hook bridge: `bin/antigravity-hook.mjs`) |
| **opencode** | Pass `--agent opencode` (transcripts read safely from `~/.local/share/opencode/opencode.db` in SQLite WAL read-only mode) |
| **kimi** | Its config has no place to inject environment variables → pass `--agent kimi` every time (recall adapter: `bin/kimi-recall-hook.mjs`) |
| **dsh** | Same → pass `--agent dsh` every time |

For kimi and dsh, put this line in their instruction files: **"Use `memo` for memory, always with `--agent kimi`"** (for dsh, write `--agent dsh`).
When you use it from your own terminal, set `AGENTMEM_AGENT` (for example `human`) or pass `--agent`.
Auto-memory and prompt-time recall also need hooks; see "Auto-memory" below.

## Use

```bash
memo add --title "Alibaba Cloud DNS: the host record takes only the prefix" --type pitfall --tags dns,aliyun
memo recall "host record"
memo forget <id> --reason "wrong"   # appends a tombstone; the original stays but is no longer retrieved
memo who                         # who is online and where; collision warnings
memo reindex                     # index broken? no need to diagnose — delete and rebuild
memo history src/app.ts --diff   # which agent changed this file, when, in what context (see below)
memo recall --facts              # this repo's latest handoffs: done / unfinished / next (see below)
memo flywheel --report           # injection attempts vs confirmations (diagnostic only, not an effectiveness metric)
memo ui                          # local web UI: browse / search / edit memories, review candidates, handoffs and edit history (see below)
```

When the body comes from a pipe you **must pass `--stdin` explicitly**: `echo "long text" | memo add --title "…" --stdin`

(Without it, stdin is not read. That is deliberate: agents usually start processes with piped stdio,
and "read stdin when --text is missing" would block forever on such a pipe.)

## What the data looks like

```
~/.agentmem/
  log/<agent>.jsonl      source of truth. append-only, one file per agent
  presence/<agent>.json  online status, TTL 15 minutes
  index.sqlite           derived index. delete it and memo reindex brings it back
```

**The logs are plain text: you can `cat` them, put them in git, edit them by hand.**
If the index breaks, don't diagnose it — delete and rebuild.

## Three design decisions and why

**1. The source of truth is one JSONL file per agent, not one SQLite database.**
Track record on this machine: the predecessor, claude-memo, once had its database locked solid by 25 orphaned processes — back when there was only one agent.
Each agent writes only its own file → write conflicts physically cannot happen.

**2. `add` does not write the index; `recall` fills it in lazily.**
The index is a single SQLite file shared by all agents; writing it in `add` would bring the write conflicts back from the JSONL into the index.
Measured: 100 concurrent `add`s collide on the lock and never finish. Now `add` only appends to a file — no lock, no SQLite.

**3. Retrieval is two-stage: first-stage retrieval (lexical + semantic, fused with RRF) → cross-encoder rerank.**

First stage = FTS5 trigram (lexical) + e5 vectors (semantic), RRF-fused, top 30; rerank = `bge-reranker-base` q8.
Vectors were once cut on the grounds that "570 MB resident × five agents = 2.8 GB" — **that arithmetic was wrong**:
it only holds for a resident daemon, while `memo` is a short-lived CLI. Measured: 574 ms to load, 6 ms per query, memory returned on exit.

Four measured findings, each of which overturned an earlier assumption:

- **The lexical path must OR the terms, not treat the whole query as a phrase.** Under trigram, a phrase means a contiguous substring, so whole-sentence queries always returned 0 hits —
  this path was **dead the whole time**; the `·字面` (lexical) marker never appeared, and you could not tell from the results alone.
  No Chinese word segmenter: the trigram index already is one. The query is cut into 3-character windows and OR-ed,
  and bm25's IDF automatically down-weights filler like 「怎么办」 ("what do I do") and up-weights rare ones like 「会话记」 (part of "session log"). A stop-word list would race new phrasings forever; IDF needs no maintenance.
- **The lexical path takes only 12 hits, the semantic path takes 30.** Both paths have equal weight and the pool is capped at 30, so after fusion it is ≈ top 15 of each;
  when the lexical path also took 30, it pushed semantic ranks 16–30 out wholesale — **a recall fix that lost a hit**.
- **Rerank must score one pair at a time.** q8 dynamic quantization computes its scale over the whole batch tensor, so batching lets neighbours shift the score of the same pair by
  **0.71 logits** — and the injection threshold sits on that score. Scored one by one, the score is a pure function of `(query, entry)`,
  and it is also **3.5× faster** (30 entries in 555 ms vs. 1977 ms as one batch — batching pads every row to the longest one, so the short documents are computing nothing but padding).
- **The injection threshold is 2.5, not 0.** "0 is the model's built-in calibration point" was concluded from the wobbling batched scores and has been retracted.

These findings come from `scripts/bench-recall.mjs`: 14 paraphrase queries (deliberately avoiding the titles' wording)
+ 8 lexical queries (pasted error strings / identifiers) + 6 pieces of genuine small talk, measuring **what rank the correct entry lands at**.
(It and `bench-rerank.mjs` run against the author's private memory store and are excluded from the current open-source tree.)

## Migrating old memories

```bash
node scripts/migrate-legacy.mjs --db <path-to-old-db>.sqlite
memo reindex
```

Idempotent — run it as often as you like. Everything is attributed to `legacy:claude-memo` — it does not pretend some agent wrote it.

## Auto-memory (claude / codex / dsh / antigravity / opencode)

You don't have to remember to write things down. Each agent's session-end hook runs, in the background:

1. **scribe** — scans new transcript content from each configured agent in `~/.agentmem/scribes.json` and uses that entry's configured small model to decide whether anything is worth keeping long-term
2. **review** — hands each candidate to **the next entry in `scribes.json` order** (wrapping around); only approved candidates get in

```bash
memo scribe --init     # required once: aligns watermarks to the current end; history is not back-filled
memo scribe            # one scan, producing candidates
memo review            # cross-review; approved ones go into the log
memo pending           # see pending and rejected candidates
```

**Wiring up the hooks** (replace `<repo>` with where you cloned it):

- Claude Code: in `~/.claude/settings.json`, under `hooks`, add
  ```json
  "SessionEnd":       [{ "hooks": [{ "type": "command", "command": "node \"<repo>/bin/auto.mjs\"" }] }],
  "UserPromptSubmit": [{ "hooks": [{ "type": "command", "command": "node \"<repo>/bin/recall-hook.mjs\"", "timeout": 10 }] }]
  ```
- Codex: in `~/.codex/hooks.json`, attach `node "<repo>/bin/auto.mjs" --agent codex` to `Stop` and
  `node "<repo>/bin/recall-hook.mjs" --agent codex` to `UserPromptSubmit`; then run `node scripts/codex-hook-trust.mjs --verify` first (compares only, changes no files),
  and once it matches, `--write` to register them — unregistered hooks are silently skipped by codex (see "Six wiring pitfalls" below).
  `--verify` checks the hashing algorithm against entries **already** registered in your codex config; on a fresh config with none, it cannot verify anything and only lists what is missing.
- Antigravity: wire `PreInvocation` and `Stop` hooks to `bin/antigravity-hook.mjs`.
  ⚠️ **Windows quoting constraint** (see `bin/antigravity-hook.mjs`): Antigravity launches hooks via `cmd /c` with Go escaping `"` into `\"`, which breaks quoted script paths with `MODULE_NOT_FOUND`. Never put double quotes inside the `command` string in `hooks.json` — use an unquoted path without spaces (or a relative script inside a plugin directory):
  ```json
  "PreInvocation": [{ "hooks": [{ "type": "command", "command": "node <repo-without-spaces>/bin/antigravity-hook.mjs --event PreInvocation" }] }],
  "Stop":          [{ "hooks": [{ "type": "command", "command": "node <repo-without-spaces>/bin/antigravity-hook.mjs --event Stop" }] }]
  ```
- OpenCode: add a complete `opencode` entry with all four fields (`format` and `transcripts` for SQLite discovery, plus `runner` and `model` — `assertRunners()` validates `runner` and `model` across the whole `scribes.json` and rejects all agents if either is missing/invalid) to `~/.agentmem/scribes.json`:
  ```json
  "opencode": {
    "format": "opencode",
    "transcripts": ["~/.local/share/opencode/opencode.db"],
    "runner": "deepseek",
    "model": "deepseek-flash"
  }
  ```
  `lib/opencode-db.mjs` reads consistent read-only SQLite WAL snapshots without locking the live OpenCode process.
  ⚠️ **Required before enabling auto-memory on existing OpenCode history**: run `memo scribe --init --agent opencode` immediately after adding the entry so existing sessions are watermarked to their current end instead of being scanned from position 0 and sent to the configured model. Also place `opencode` in `scribes.json` next to a different-vendor neighbor (see review ring order below).
- Kimi Code (recall only): attach `node "<repo>/bin/kimi-recall-hook.mjs"` to `UserPromptSubmit` in Kimi's `config.toml`.
- dsh: run `node scripts/install-dsh-plugin.mjs` from the repo. The installer writes this repo's recall-script path into the installed copy of the plugin, and reads (never writes) `~/.dsh/profiles/web/cordis.patch.yml` to check that the plugin is enabled (`insert: agentmem-dsh-recall`, or `name: agentmem-dsh-recall` in an `insert` list), telling you to add it if it is missing.
  `--dsh-home <dsh root>` or `--dest <plugin dir>` changes where it installs; the `AGENTMEM_RECALL_HOOK` environment variable takes precedence for the recall script.
  ⚠️ After moving the repo, rerun the installer or set `AGENTMEM_RECALL_HOOK`; if the script cannot be found, the plugin says so once per process in `dsh-recall.log` under `AGENTMEM_HOME` (default `~/.agentmem`), and dsh carries on.
  If a DSH upgrade leaves Stop automation unregistered because the hooks bridge resolves an old protocol, run `node scripts/ensure-dsh-hook-protocol.mjs`; it checks the desktop profile and installs the matching protocol only when required exports are missing. Restart DSH after a repair.

Models are configured in `~/.agentmem/scribes.json` (generated from `DEFAULT_SCRIBES` in `lib/scribe.mjs` the first time `scribe` / `review` / `handoff` runs). **Model names will rot**, so they live there rather than in the code.
Each agent sets only `runner` (how to call the model) and `model`; **agentmem builds the command line itself** — the config cannot contain commands:

On Windows, a desktop app started by an already-running Explorer may not see newly changed user environment variables. As an optional fallback for `DEEPSEEK_API_KEY` / `MOONSHOT_API_KEY`, create `~/.agentmem/model-keys.json` containing only those names and their values. Existing non-empty environment variables always win; a missing or unreadable file is ignored. Restrict the file to the current user after creating it:

```powershell
icacls "$env:USERPROFILE\.agentmem\model-keys.json" /inheritance:r /grant:r "${env:USERNAME}:(F)"
```

| runner | How it is called | Why |
|---|---|---|
| `claude` | `claude -p` with an empty tool list, no MCP, no hooks, no session file | The tool list is an allow-list, so tools added in the future do not show up automatically; with hooks on, the recall hook would stuff unrelated memories into the review prompt |
| `deepseek` / `kimi` | `bin/llm-api.mjs` calls the API directly (keys from `DEEPSEEK_API_KEY` / `MOONSHOT_API_KEY`), started with `NODE_USE_ENV_PROXY=1` | No tools and no session files, so by construction it cannot act; Node's built-in fetch ignores `HTTPS_PROXY` by default, so without that switch it fails on networks that require a proxy; error output has keys scrubbed first (some services echo the received Authorization header in a 401) |
| `codex` | `codex exec` with a read-only sandbox, `config.toml` not loaded, sub-agents off (`agents.enabled=false`), and each tool feature turned off one by one | Used where judgement matters (reviewing claude's candidates): in the author's actual use it is more reliable at this kind of judgement than API models at the same price. ⚠️ It cannot be fully locked down: tools can only be turned off feature by feature (a deny-list); measured, what remains after turning everything off is shell / apply-patch (writes blocked by the read-only sandbox), MCP resource reads and web search — and if an auto-update adds a new feature, the deny-list may miss it |

Prompts always go through **stdin**, never the command line. `model` in the config accepts only letters, digits and `. _ - : /`: claude is started through `cmd.exe /c claude.cmd`,
and cmd re-parses the arguments — in Codex review round 20, a `model` of `safe&echo…&rem` ran an extra command and cut off the safety flags after it;
command lines started through cmd refuse to run if they contain any cmd metacharacter (a second layer). `base` (the API address for direct calls) accepts only https; plain http on loopback is for the acceptance tests only.

The default ring in `DEFAULT_SCRIBES` (`lib/scribe.mjs`) is **claude → codex → dsh → antigravity → claude**, where each agent's candidates are reviewed by the **next key in `scribes.json` order** (wrapping around):

| agent | default scribe runner / model | default reviewed by (next key in ring) | recorded by | recall triggered by |
|---|---|---|---|---|
| claude | `claude` / `haiku` | codex (`codex` / `gpt-5.6-luna`) | `SessionEnd` hook | `UserPromptSubmit` hook |
| codex | `codex` / `gpt-5.6-luna` @`low` | dsh (`deepseek` / `deepseek-flash`, direct DeepSeek API) | `Stop` hook | `UserPromptSubmit` hook |
| dsh | `deepseek` / `deepseek-flash` (direct DeepSeek API) | antigravity (`kimi` / `kimi-k2.7-code-highspeed`, direct Moonshot API) | `Stop` hook / custom cordis plugin | custom cordis plugin |
| antigravity | `kimi` / `kimi-k2.7-code-highspeed` (direct Moonshot API) | claude (`claude` / `haiku`) | `Stop` hook (`bin/antigravity-hook.mjs`) | `PreInvocation` hook (`bin/antigravity-hook.mjs`) |

> ⚠️ **Important when customizing `scribes.json`**: `reviewerOf()` selects the next entry purely by key order and does **not** enforce model-vendor distinctness automatically. When adding `opencode` or removing an agent (e.g. `claude`), arrange the keys in `scribes.json` so adjacent entries use different vendors/runners.

**scribe reads transcripts from disk; it does not need to run inside the process being scanned** — so any agent's hook can scan all configured agents,
and since the logs are append-only, a late scan loses nothing.

Six wiring pitfalls, all hit in practice:
- **codex kills the worker its hook started** (fixed 2026-10-09): codex runs hooks inside a Job, waits for the hook's output to close, and on timeout (30 s)
  terminates the whole Job (Codex review round 11, reading `hooks/command_runner.rs` in 0.162). The old hook measured about 32 s and ended by timeout —
  presumably because the `detached` worker inherited the hook's output pipe (this step is an inference). So the worker started by the Stop hook, and the model processes it called, were all killed:
  for about 17 hours starting 2026-10-08 16:47, auto-memory **never once finished**; auto.log held only a run of start lines and no errors at all
  (every trigger in that period came from codex exec; claude's SessionEnd does not kill).
  Fix: on Windows the worker is started via WMI (`Win32_Process.Create`); its parent is the WMI service, it is outside the host's Job and inherits no handles (the hook now ends normally in 3.5 s).
  Processes started by WMI do not inherit environment variables (the `HTTPS_PROXY` proxy setting exists only in the environment the hook inherited), so the full environment is handed over directly via `Win32_ProcessStartup.EnvironmentVariables`
  (Unicode) — **never written to disk, never put on a command line** (it contains API keys).
  The worker checks a random token to confirm the environment arrived; if it did not, it does not run and reports so in the store named by `--home`. If WMI cannot start it, it falls back to spawn and notes that in auto.log.
  Gate: `node scripts/acceptance-detach.mjs` — builds its own kill-on-close Job host (`scripts/jobhost.ps1`). The control group proves it really kills
  an ordinary detached child; the test group uses a barrier: after the host exits, the worker must still be parked inside the model call with its process alive, and only finishes once released.
  (This reproduces one way of killing; killing by session, by global scan or by PID is not covered.)
- **Processes started by WMI cannot see commands installed from inside the Claude app** (2026-10-09): the Claude desktop app is MSIX-packaged, so anything installed into `%APPDATA%` from inside it
  is redirected into the app's private directory and is invisible outside the package. The codex shim was one of these — once the worker started via WMI, every call to `codex.cmd` failed with
  "not recognized as an internal or external command". The shim has since been installed into the real `%APPDATA%\npm` from outside the package. Model error output: bytes that are not valid UTF-8 are now decoded as GBK instead of coming out garbled (judging only by "does the decoded text contain �" would corrupt valid output).
- **Windows popping up and stealing focus at session end** (fixed 2026-10-08): the worker is started `detached`, which on Windows means **it has no console**;
  the `memo scribe/review` it starts have no console to inherit, so the system creates a visible one, which Win11 hands to Windows Terminal by default
  → 2 windows and 2 focus steals every time a session ended (and codex/dsh's Stop fires after every reply).
  The fix is `windowsHide: true` when the worker starts children; the claude/codex/dsh below all inherit that hidden console.
  Gate: `node scripts/acceptance-nowindow.mjs` — enumerates real windows and watches the foreground, instead of checking whether the code sets that option.
- **codex's `hooks.json` has a `trusted_hash` allow-list**: unregistered hooks are **silently skipped, with no error**.
  The registration algorithm has been reverse-engineered; `scripts/codex-hook-trust.mjs --verify` first checks it against existing entries (7/7) before writing.
- **codex injection needs both `systemMessage` and `additionalContext`**; measured, either one alone has no effect.
- **The official dsh bridge's `UserPromptSubmit` never fires** (root cause unconfirmed), so recall goes through a custom plugin,
  `dsh-plugin/`. It lives in a pnpm-managed `node_modules`, and **`pnpm install` silently wipes it** —
  to restore: `node scripts/install-dsh-plugin.mjs`.

### Four gates, three of which need no trust in a model

| Gate | Decided by | What it stops |
|---|---|---|
| No write operations in the window | Script | Sessions that "spent all day reading code" — **the model is never even loaded** |
| Citation not found in the source | Script | Fabrication. Each quoted fragment is searched for verbatim first, then loosely (ignoring whitespace and quote styles); **every fragment between ellipses must be found**, and a match that starts or ends in the middle of a number does not count (the search continues); once found, what the reviewer sees and what is archived is **the original text cut from the source by position**, with context: fragments within 400 characters of each other are given together with the text between them, both ends are extended to the enclosing sentence plus one more, a cut that lands mid-word / mid-number is completed, a cut short of a sentence boundary is marked `…`, and each excerpt is at most 2000 characters. The model's own quotes are kept separately as `modelQuotes`. On a mismatch the model is **asked once more with the error attached**; only if both attempts fail is the candidate dropped |
| **Verbatim identical** to an existing memory | Script | Things already recorded (only verbatim duplicates are blocked; items with similarity ≥ 0.96 are still published, with the closest existing entry handed to the reviewer for comparison — see below) |
| Cross-review | A model **from a different vendor** | Diary entries · claims with no evidence · one-off details written up as general rules |

**When a reviewer is unavailable, candidates stay in `pending/` — never approved by default.** Approving by default is the same as having no review.

**The models called by scribe / review may not use any tools** (since 2026-10-12). Transcript excerpts sent to a model are **untrusted input** — measured that very day:
the `claude -p --model haiku` called by scribe had every tool and MCP server and inherited the user's permission settings; the excerpt it read happened to contain a code review report,
and it went ahead and edited agentmem's own `lib/scribe.mjs` (nobody asked; once noticed, the process was killed and the change saved aside and reverted).
The first fix was "the config must include these flags"; Codex review round 19 pointed out that renaming or repeating a flag gets around it — so now the config
can only choose a runner and the command is generated by code (see the table above); old configs that still contain a `run` array refuse to run.

### Nothing lost, nothing duplicated: mutual exclusion instead of negotiation (reworked 2026-10-08)

| Mechanism | What it prevents |
|---|---|
| **auto lock** (named pipe) | A burst of triggers starting several workers at once. codex/dsh's Stop fires after every reply, and when scribe/review call `codex exec` / `claude -p` those fire their own hooks too; auto.log has shown 5 in one second |
| **writer lock** (named pipe, shared by scribe and review) | A manual `memo review` colliding with the background one; only one process at a time changes watermarks / pending / log |
| Model call fails → **watermark rolls back**, and that agent's circuit breaker trips for this round; the log records the reason the model itself reported | Operational failures (logged out, network down, quota) causing a session to be treated as "already seen" and skipped forever |
| During review, if a reviewer fails **twice in a row**, or its failures this round add up to **twice the single-call timeout** (10 minutes) → **it is not called again this round**; its candidates wait for next time, and the summary line says "unavailable this round, skipped N". A success in between resets the consecutive count (not the cumulative time); a problem with **this particular candidate** (the prompt cannot be built, or exceeds the command-line limit) holds back only that candidate and does not count. A review round stops starting new calls 20 minutes in | When a reviewer's endpoint keeps erroring (dsh returned 502 continuously on 2026-10-10), review hammered it over a hundred times, burned the 30-minute step limit, and could not finish what the other reviewers could review; with failures alternating with successes, the consecutive count kept resetting, and seven timeouts is 35 minutes; conversely, one bad candidate must not stall a healthy reviewer for the whole round |
| Prompts go **only through stdin**; when the process for one segment cannot start (command line too long, etc.), **that file stops at that segment and its watermark stays put**, while other files proceed; the wrong quotes attached to a retry are capped at 1000 characters; before review, candidates are **checked for duplicates against the current store once more** (verbatim duplicates are rejected outright; for close ones, the closest existing entry is handed to the reviewer) | Skipping a segment that could not be sent = treating it as "seen, not worth keeping" when not one word of it was sent (review round 18); when dsh received prompts on the command line, a whole set of length estimates came with it (rounds 17–19), none of which is needed now that it calls the API directly; several candidates in one batch about the same thing were not yet in the store when scribe ran — in one round on 2026-10-20, the same thing passed 7 times under different wording |
| Publishing a candidate takes three steps: write `.tmp` (recording the window it covers) → **save the watermark** → rename; leftover `.tmp` files are reconciled at the start of the next run: if the watermark has passed it, publish it; discard it only when it **can be proven** that the watermark has not passed it and the source session is still within scan range; anything else (metadata missing/empty, source session gone, author no longer in the config) is quarantined | scribe being killed between the two steps: either a rerun produces the same segment again (duplicate), or nobody ever processes that content again (loss). **Exactly once** |
| Candidates, watermarks and rejection records are all written to a temp file first and then renamed | A kill mid-write leaving an unreadable file |
| Large windows are **cut into segments of ≤24000 characters, each sent to the model in turn** (cut at the start of a prompt where possible), with the **watermark saved as soon as each segment is done** (including segments with no candidates); if a segment fails, the watermark rolls back only to that segment | Previously only the last 24000 characters of a window were sent while the watermark jumped past the whole window — after an outage, the front of the backlog was marked as seen without ever being read; a kill mid-way re-asked every segment already judged |
| **Continuation marker** (`#continue` in the watermark table): a window that passed pre-screening but was not finished resumes from the watermark next round **without being pre-screened again**; **it only runs to the original window's end**, and anything appended later counts as a new window | The only write operation was in the part already done, so the remaining suffix got re-pre-screened as "touched nothing" or "too short" and skipped without ever reaching the model; if the continuation end followed the end of the file, a session that keeps growing would stay in continuation forever and later files would never get a turn |
| **At most 20 model calls per agent per round** (`AGENTMEM_SCRIBE_MAX_CALLS`; **retries count**); when the limit is hit, it stops at the start of a segment and carries on next round | A backlog of hundreds of thousands of characters calling the model dozens of times in one round, then being killed by auto's 30-minute limit — paying again and again without making progress |
| A window that is **too short (under 200 characters) does not advance the watermark**; it waits for more content to accumulate; once a session has been **idle for two hours** it is sent anyway; it is skipped only if it touched nothing | dsh's per-turn summaries are truncated to "50 characters of prompt, 120 of reply", so a single turn is at most 177 characters, and dsh triggers a scan after every reply: every turn was under 200 characters and got skipped, never seen; a session that ends on a short tail would never send it |
| For two codex records of the same message, **only the first occurrence in the whole file counts** (by id); deduplication **compares only against what is already in the store**, not against candidates still awaiting review; **only verbatim duplicates are blocked outright** — items with similarity ≥ 0.96 are still published, with the closest existing entry (id, text, similarity) handed to the reviewer to judge "is this the same thing?" | When a segment or window boundary falls between the two records, the same message is sent twice; using unreviewed candidates to suppress new ones; e5 scores two different facts (port 3001 / 3002) at 0.988, so blocking by similarity would drop a different fact as "already recorded", with the watermark moving past and no way back |
| dsh sessions are split by **completed turns**, one turn per line (turn n on line n-1); the turn still in progress does not count; old watermarks are **converted all at once before scanning starts and written to disk immediately** (not converted during `--init`); dsh staging files carry a coordinate version, and old staging files without one are all quarantined | The old split put the "todo" and "touched something" states after the turns, so a new turn was inserted before them and position-based watermarks went out of alignment; converting only in memory means that if a `.tmp` staged with new coordinates was killed before the watermark was saved, the next reconciliation would compare an old watermark against a new window and get it wrong; when `--init` exits on a read failure, other agents' watermarks would already have been converted on disk |
| review processes candidates **in place**; it first checks whether this id already has a **complete** verdict (log parsed line by line, rejected by id), and if that cannot be read, leaves it for a retry | Being killed between "write the verdict" and "delete the candidate" and writing it again next time; a half-written line counting as "already in the store" and the candidate being deleted; the same id ending up both rejected and approved |
| Every record has a newline before and after it (`\n{…}\n`), regardless of how the file ends; "complete" = "parses" (the index and review use the same definition) | A new record appended right after someone else's half-written line and corrupted along with it — deciding by looking at the end of the file first is racy (the half line can appear after you look), and Codex round 5 broke it in practice; a line being written while the index is built never making it into the index |
| **A read failure aborts the whole round**: if the watermark table, reconciliation or `--init` cannot read, they exit; only "read fine but does not parse" is treated as half-written | Treating a read error as "empty": deleting committed candidates as uncommitted (loss), or skipping reconciliation and advancing watermarks anyway (later duplicates) |
| Unreadable candidates and unparseable `.tmp` files are renamed to `.corrupt`, never deleted | A bad file silently deleting a candidate; a `.tmp` corrupted after it was written, when the watermark was in fact saved — deleting it loses that content forever |
| review **reads back** its own log entry to confirm it is complete before deleting the candidate; if `memo add` cannot read its record back, it writes it once more, and errors out if that also fails | One append being split by a short write with someone else's write landing in between, corrupting the record after the candidate was already deleted (or add printing "recorded" when nothing was) |
| `.claimed` files left by older versions are **not taken back automatically**, only listed in `memo pending` | An old review still running at the moment of the upgrade committing alongside the new one |
| The hook exits 0 even if it cannot start the background worker | The memory system breaking session shutdown |

**Known limits** (not oversights — deliberate):
- `memo add` / `forget` **do not take a lock**: agents call them constantly and must not be held up by a review that runs for minutes. The cost is that they may append to the same file at the same time as review; "separate half-written lines first" covers that.
- Locks on Linux use abstract-namespace sockets, **unverified on this machine**; macOS cannot get the lock, so scribe/review refuse to run (better not to run than to run concurrently).
- "Killed between two writes" is tested with **failpoints** (environment variable `AGENTMEM_FAILPOINT`), and "EIO on read" with read-fault injection (`AGENTMEM_FAULT`) —
  the latter cannot be produced on a normal file on Windows. When neither variable is set, each costs one string comparison.
- There are blank lines between records in the logs: the price of "a newline before and after every record"; everything that reads the logs skips blank lines.
- **Old watermarks may already have skipped a line**: before 2026-10-08, the transcript reader counted a half-written line at the end of a file towards the watermark.
  If a session happened to be mid-write when it was scanned, that line has already been passed and the new code cannot recover it.
  Subtracting one across the board would rescan lines already processed, and there are no historical window records to tell which sessions were affected — noted, not fixed.
- **When a `.cmd`-wrapped model times out, grandchild processes may survive**: the timeout can only kill cmd.exe itself (measured in Codex review round 18).
  The claude family no longer has any tools, so leftover processes only use resources; the codex family still has shell (writes blocked by the read-only sandbox) and web search — see the runner table above.
- **When a single line alone exceeds 24000 characters, only its tail is read**: large windows are already cut into segments and sent one by one (see the table above);
  truncation is only unavoidable when a single message exceeds the limit. Truncation is reported on stderr (auto.log) with the file, line number and length,
  but the watermark still moves past it — the truncated part will not be read again.
- **A source excerpt is only part of the source**: when a qualifying condition is two sentences away, or in a distant paragraph ("all of the following are forbidden…" several sentences earlier), the reviewer cannot see it.
  No finite excerpt can cover that; the review prompt says plainly that "the excerpt is only part of the source", and beyond that it is down to a human.
  The excerpt logic gets a new version every time it is fixed (currently `source-span-v4`). Candidates from older versions are **re-excerpted with the current rules** before review, provided the content checks out:
  from v4 on, candidates store a hash of the whole window (`windowSha`), which must match; earlier ones stored only the last 3000 characters of the window (`excerpt`), and the end of the rebuilt window must
  **equal it exactly**; when the window is longer, the front cannot be checked, and every re-cut excerpt must fall within those 3000 characters. Anything that cannot be checked (too old, no window information,
  dsh with the old split, the session rewritten under the same path, a quote in the uncheckable front part) is marked "not to be taken as fact" in the review prompt.
- **Sentence boundaries are only Chinese sentence-final marks (。！？) and newlines**: English `. ! ?` appear in the middle of paths, URLs and quoted values, and an allow-list would never be complete.
  The cost is that English content carries a bit more context. Chinese sentence-final marks can also appear inside values (`"甲！乙！丙"`, i.e. "A! B! C!"), so an excerpt is **marked … whenever it does not reach either end of the source**,
  even when it stops on a sentence boundary — the value may be incomplete, but it never pretends to be complete.
- **A question and its answer can still end up in different segments**: segments are preferably cut at the start of a prompt, but when a single reply is longer than half a segment it has to be cut mid-reply,
  and the model reading the second segment cannot see the question.
- **dsh changed its split** (2026-10-09): old watermarks are all converted as "old watermark minus 3, capped at the number of completed turns" (at most 3 lines of an old watermark were not turns) —
  better to look at two extra turns (possibly producing one duplicate candidate) than to miss any. "How many lines there are now under the old split" cannot tell whether something was seen: dsh clears its todos at the start of every turn,
  so the length can stay the same while a turn is added (Codex review round 10). **Turns already swallowed by the old split cannot be recovered.** dsh's todos are no longer extracted: they get rewritten,
  have no stable position, and their content is in the turns anyway.
- **A too-short ending waits two hours before being sent**: if a session stops on a segment under 200 characters, that segment waits; it is sent once the file has not been written for two hours.
- **"Is this the same thing?" is now the reviewer's call**: e5's similarity scores for Chinese run high across the board — two different facts (server A / port 3001 vs. B / 3002) measured 0.988,
  while "the same thing reworded" was only 0.9702. The two distributions overlap and no single line separates them, so similarity is only used to find "the closest existing entry" for the reviewer to compare against,
  and nothing is dropped on similarity alone. If the reviewer gets it wrong, the item is still archived in `rejected/` (recoverable), unlike before, when the watermark moved past and the candidate was gone. The cost is one extra review for near-duplicates.
- **The same thing can produce two candidates before review**, and if both are approved, both go in: a duplicate is better than a loss.
- **Check before manually restoring a `.corrupt` file**: quarantine only means "not sure whether it was committed", not "definitely never processed".
  Its window may already have been redone, producing a candidate with a different id; renaming it straight back to `.json` would let the same content into the store under two ids
  (review dedupes only by id — measured in Codex review round 8). In `memo pending`, "quarantined" marks files whose content is intact, and "corrupt" marks files that cannot be read.
  Steps to restore: ① look at its `sourceFile` / `window` / `layout` and this session's watermark in the watermark table; ② search `log/`, `pending/` and `rejected/`
  for a result from the same content (by title, by window); ③ if there is none, first restore the config to what it was when the file was produced (if it was quarantined because its author is no longer in the config,
  add that agent back first), then rename the file back to `.json.tmp` and run `memo scribe` once so reconciliation can decide again; ④ do **not** bulk-rename old dsh staging files
  of unknown coordinate version to `.json`.
- **"A read failure aborts the whole round"** means a broken watermark table or `.tmp` stops auto-recording until it is fixed. The reason is written to `~/.agentmem/auto.log`,
  but there is **no active alert** — you will not know unless you read the log. A transcript that cannot be read only skips itself, and is logged the same way.

**Why named pipes rather than lock files**: a lock file can only judge "is the holder dead?" by time, which means expiry, takeover and heartbeats,
and those three together are a chain of races — measured with the old version: 5 workers ran into a stale lock and **all 5 ran**.
Only one process at a time can listen on a named pipe, and the moment that process dies (even if killed), the system reclaims it.
review's old "claim" scheme (atomic rename → reclaim by time → random suffix → confirm ownership) had the same disease:
it let concurrent processes negotiate with each other, every added layer still left a narrower window, and two rounds of adversarial Codex review broke it with injected timing.
If they never run concurrently, none of those windows exist.

A detour along the way, recorded here so nobody takes it again: using a hash of "transcript file + window start line" as the candidate id means a rerun gets the same id, so no duplicates —
but by the time of the rerun the session may have grown; same window start, more content, same id, so it was treated as "already in the store" and deleted, and **the extra part was lost for good**.
That trades "possibly duplicated" for "possibly lost", which is worse (pointed out in Codex review round 4, reproduced by acceptance test 29b).

Acceptance: `node scripts/acceptance-scribe.mjs` tests 15–33 (including 29b–29u) + `acceptance-core.mjs` tests 9–13
+ `acceptance-detach.mjs` (the worker outlives its host) + `acceptance-nowindow.mjs` (no pop-up windows).
Timing-dependent tests are ordered with **synchronization barriers** (test stubs take numbered tickets; the test decides who waits and who wakes first), not by "sleep 1.5 seconds and hope";
every fix has been mutation-tested (remove it, and the corresponding test must turn red).

### Two measured numbers

**The 0.96 dedup threshold is not a guess.** The same thing reworded: 0.9702 · same domain but different things: 0.8837 · across domains: 0.8884.
e5's similarity for Chinese runs high across the board (two genuinely unrelated entries still score 0.88), so the usable gap is only 0.89–0.97, and 0.96 sits inside it.

**"Verify faithfulness" cannot be left to a model.** Early on, the whole 16000-character window was given to the reviewer,
and `gpt-5.6-luna@low` ruled "not mentioned in the source" — when those words appeared in the source 13 / 5 / 2 / 2 times.
Cheap models cannot do needle-in-a-haystack checking, and the result was **systematic false rejections**.
So now scribe hands over citations, a script checks them verbatim, and the reviewer only judges reusability within a short context.

### Where it honestly stands

Measured with real models, the approval rate is about **1/4**. Most rejection reasons hold up (the body uses facts beyond the citations,
a one-off checklist written up as a general rule), but this gate **favours precision over recall** —
what gets in can be trusted, at the cost of missing things. To loosen it, edit the review prompt in `lib/scribe.mjs`.

**It complements, not replaces, explicit `memo add`**: strategic judgements like "this project isn't worth doing" cannot be seen in a transcript by scribe.

**The known ceiling of recall (measured 2026-09-28)**: of 22 queries, **20 are found by first-stage retrieval**,
so the bottleneck **is not the first stage**; what gets stuck are 4 queries **with no wording in common** —
for example, the question is a colloquial description of a symptom while the stored title is the technical term (asking 「第一次跑就把所有旧记录都翻了一遍」, "the first run went through every old record", when the title says 「冷启动没设起点」, "cold start had no starting point"):
handed directly to the reranker, that pair scores only −4.39, and only when 「冷启动」 ("cold start") literally appears does it get +2.94.
**It is not that the pool is too small** (a bigger pool does not help — measured); the cross-encoder simply cannot bridge a paraphrase with zero anchors.
The only cure would be query rewriting / HyDE, which means one extra model call per prompt — not done for now; this ceiling is noted.

## Edit history (`memo history`)

Answers, across agents, "who changed this file, when, in the context of which request, with which tool, and did the tool report success or failure".
Design: [docs/design-edit-history.md](docs/design-edit-history.md) (in Chinese).

```bash
memo history --scan                      # scan every agent's transcripts and build the index (the auto worker runs this first every round; no model calls)
memo history lib/scribe.mjs              # look up a file; directories end with / or \, or pass --dir
memo history lib/ --by codex --since 2026-10-01 --grep port --limit 50
memo history lib/scribe.mjs --diff       # fetch what changed from the original transcript (redacted, then truncated; --raw for the original)
memo history --unknown                   # calls with an unknown path / stitched-together patches: not findable by path, listed here
memo history --probe                     # self-check: how many files were found, and whether the candidates in raw lines match the index
memo history --redact <id>               # clear the context / request summary stored by mistake for one call (id is the 12 characters shown in results; the only operation that rewrites chain)
```

| | How | Why |
|---|---|---|
| What is stored | **An index only**: who, when, which file, which operation, the result the tool reported, the context before the call (type + a 200-character summary, redacted first), where the original transcript is and a hash of that line. **Not one character of the change itself is stored** | Copying the content would store the secrets and private content in the transcripts a second time; to view it, it is fetched from the original and only shown if the hash matches |
| One record = one native tool call | One codex `exec` that changes ten files is still one record; when the parser is upgraded the whole record is replaced | No "new version only half written" or "old version shown twice" |
| Versions | Each record carries a hash of its arguments; if the same call is rewritten in the source, or two copies differ, they count as different versions and are flagged in queries; fetching uses only a copy of the same version | Never showing a different copy's content as the original of this call |
| Calls that vanished from the source | Only after a full rescan completes, with every file the call appeared in still present and fully read, is an empty record added to cover it; calls whose source file was deleted are kept | Covering it halfway through an upgrade rescan would hide calls that are still intact in another copy |
| Context classified by origin | A human request / a delegated task / a background notification / a resume summary / a system injection / copied from a parent session / undecidable | On this machine, "the nearest user record before the call" is mostly tool echoes, resume summaries or injected instructions — not something a human said |
| Watermark | Byte offset + head and tail anchors + file identity; on a mismatch, rescan from the start (deduplicated by id); a full rescan starts every 24 hours and completes over several rounds, and `--probe` shows when the last one finished | Anchors cannot see a same-length rewrite in the middle, so the full rescan is the backstop; no fixed catch-up deadline is promised |
| No getting stuck | A file that made no progress this round yields; incremental and full scans take turns going first; single lines are capped at 32 MiB and a decompressed dsh frame at 64 MiB — exceeding either stops that file and is reported by `--probe` | One permanent broken tail must not eat the whole round's budget |
| dsh's compressed sessions | Boundaries are found from the zstd frame structure (RFC 8878), not by splitting on the magic number; frame and line positions are tracked separately; after a bad frame, skip to the next newline; forked sessions are cut at the last inheritance marker | The magic number can occur inside compressed data; a line can span frames; a half line after a gap must not be treated as a whole one |
| Clearing | `--redact` clears every version of that call plus the cached copy in the watermark, and records the summary's hash so a rescan will not write it back | Changing just one line would let the old versions and the next scan bring it back |

**Honest limits**: files changed by shell commands are not recorded (`sed -i`, `Set-Content`…); patches inside a codex `exec` are found statically
and marked "possible call, execution unknown", and ones that are not a single string literal (4 of 80 in this machine's history) only get a location; once the original transcript is deleted, only the index remains;
what is recorded is **what the transcript says** (a tool reporting success does not mean the file is still that way, and the context is "the nearest one before the call", which does not prove causation).
Acceptance: `scripts/acceptance-history.mjs` (zstd frames, redaction), `scripts/acceptance-chain.mjs` (synthetic sessions from four agents; incremental, replay, rewrite, upgrade, versions, covering, budget, clearing, self-check).

## Repo handoffs (`memo handoff` / `memo recall --facts`)

Answers "where was this repo left off, what is left, what comes next", for an agent starting cold or for yourself in a new session. Design: [docs/design-session-facts.md](docs/design-session-facts.md) (in Chinese).

```bash
memo handoff --scan     # run by the auto worker every round: writes handoffs for sessions that have stopped (idle for 2 hours)
memo handoff --now      # don't wait two hours, do it now (before signing off, before switching machines)
memo handoff --due      # the earliest time any session will have been idle for 2 hours (the same algorithm the due timer uses)
memo recall --facts     # the latest handoffs for the repo containing the current directory; --repo / --by / --since / --limit / --distinct-session
```

| | How | Why |
|---|---|---|
| When one is written | The session has been idle for 2 hours and there is enough new text since the last handoff (dsh's summaries are truncated, so its threshold is lower); touching files is not required | Discussion, design and read-only review are progress too |
| Who scans | The auto worker scans every round; if some sessions have not been idle long enough yet, it starts a **due timer** (`bin/handoff-timer.mjs`, at most one at a time) that sleeps until the earliest due time and then runs auto once | At the last Stop the session has only just stopped; without a timer nothing would trigger two hours later, and that stretch would never get a handoff |
| How it is written | A separate model call (not merged with experience extraction) that sees only the last 24000 characters of this stretch + the first request + the files touched; it outputs done / unfinished / next + verbatim excerpts | There was no way to prove a merged call would not drag down experience extraction; a handoff is about the state at the end |
| Files touched | Looked up in the edit-history index (same session, this stretch's time range: from before the last read started to the end of this stretch); tool results keep success / failure / unknown / found statically, and mixed results are listed as they are | The model does not get to invent a file list; edits written during the model call are left for the next stretch |
| Review | A model from a different vendor reviews each one, handoffs ahead of experience candidates: every item listed as done needs a source quote, and failures or mere plans do not count as done; a reviewer that returns something other than a verdict also counts as a failure towards its circuit breaker; redaction happens at the moment it goes into `facts/` | Redacting only the excerpts and not the body would make the two disagree, and a real model rejected entries because of it; a reviewer returning `{}` used to never trip its breaker |
| Injection | Attached only when the prompt shows a handoff intent such as "continue / last time / where were we / progress / next step" (the single word 「继续」, "continue", counts), once per session, with a marker separate from experience recall; handoffs are looked up first, and experience recall gets the remaining time (8 seconds for the whole hook by default) | Unrelated progress stuffed into context only misleads; the host kills the hook at 10 seconds |
| forget | Tombstones are honoured in both `log/` and `facts/`; if the tombstone directory cannot be read, the query fails instead of assuming there are none | Otherwise a withdrawn handoff would reappear after an index rebuild |

**Honest limits**: only the last 24000 characters of each stretch are read; kimi has no handoffs, and dsh's per-turn summaries are truncated; a session spanning several repos is filed under its last cwd;
a handoff records **what the transcript says**, and for tool results the edit history is authoritative; history from before this feature shipped is not back-filled; after a reboot the timer restarts only on the next session event;
copied transcript files are only protected against replaying an identical stretch; handoff intent is a lexical heuristic, and each session gets at most one attempt per path.
Acceptance: `scripts/acceptance-handoff.mjs`.

## Web UI (`memo ui`)

![memo ui](docs/ui-desktop.png)

```bash
memo ui                 # starts a local server on 127.0.0.1:7777 and opens it in your default browser
memo ui --port 8800 --no-open
```

Five views in the left rail of a viewport-locked 3-pane workbench: **Memories / Handoffs / Review / Active agents / File history**. You can create, edit and forget memories (all undoable), approve / reject pending candidates by hand, and inspect a file's edit history.
Includes Light & Dark themes (follows system preference by default, with a manual switcher in the rail) and keyboard shortcuts (`/` to search, `↑`/`↓` or `j`/`k` to step through entries, `Esc` to dismiss inline editors).
The interface is in English by default; switch to Chinese from the Language menu in the sidebar (only language and theme preferences are stored in `localStorage`, never the token).
It is another face of the CLI, not a separate implementation: reads and writes go through the same code, the same log and the same lock as the CLI. Design: [docs/design-ui.md](docs/design-ui.md) (in Chinese).

| | How | Why |
|---|---|---|
| This machine only | Listens on 127.0.0.1 only; every start generates a one-time token placed after the `#` in the URL, and every API call must carry it | Any web page in your browser can send requests to 127.0.0.1, so "local only" alone does not stop anything |
| Cross-site protection | Checks the Host header (against DNS rebinding); write operations accept only POST + `application/json` and reject a wrong Origin; no CORS headers are sent | Ordinary pages' forms and no-cors requests cannot trigger writes |
| Injection protection | Memory content is always inserted as plain text; a strict Content Security Policy (CSP) allows no inline scripts and no external resources | Memories come from transcripts, which may contain HTML and prompt injection from other people's web pages |
| Changing = appending | Editing writes a new record first, then forgets the old one; undoing a forget writes the original content again as a new record | The log is append-only; forgetting an id is permanent |
| Edit history | Only the redacted change is shown, with no switch for the original; nothing outside the data directory is read | Changes live in the original transcripts and may contain secrets |

Reloading the page loses the token (it is kept in memory only); reopen it with the URL printed in the terminal — this is deliberate: the token is never written to browser storage.
Acceptance: `scripts/acceptance-ui.mjs` (starts a real server and attacks each security constraint in turn).

## Deliberately not doing

Cloud servers · accounts and passwords · multi-tenant / team layer · promotion review · redacting memory bodies · email ·
cloud sync · MCP · a resident daemon (the handoff due timer exists only while some session is waiting to come due, and exits when done).

Maybe later, if needed. **That is exactly how the previous project grew until it was abandoned.**
