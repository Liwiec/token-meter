# Token Meter

Token Meter is an Orca sidebar plugin for tracking token usage, generation speed, model pricing, live input/output telemetry, and 5-hour and weekly quotas across Claude Code, Codex, Gemini CLI, and Antigravity.

## Acknowledgements

Token Meter is based on [Token Pulse](https://github.com/wilsonliu123/orca-token-used) by Wilson Liu, released under the MIT License. Many thanks to Wilson Liu for the original plugin. This version adds an all-time statistics period, Codex zstd archive and external backfill ledger support, and daily freezing of history older than 21 days, and is maintained separately from the original project.

## Install

In Orca, open **Settings → Plugins**, search the community plugins for **Token Meter**, and install it. Orca keeps plugins installed this way up to date by default.

To install from GitHub instead, choose **Add plugin → From a Git URL…** on the same page and enter `https://github.com/Liwiec/token-meter`, or run:

```bash
orca plugin install Liwiec/token-meter
```

Plugins installed from a Git URL do not update automatically; use **Check for update** on the Plugins page.

The plugin uses Orca's `trusted-worker` profile. Orca will show the requested access and ask you to approve it before the worker runs.

The manifest keeps the original plugin id `token-pulse`, so the plugin's stored history and settings carry over from an earlier local install. Do not install it alongside Token Pulse on the same Orca host.

## Watch another computer's usage

Install Token Meter the same way on both computers. With Orca on a laptop paired to a desktop, the laptop then shows the desktop's token usage and quotas:

- **Desktop (the host)**: keep the Orca desktop app open. It shows its own usage.
- **Laptop**: with one paired host, the panel and the status bar show the desktop right away; with several, pick one under the title. Pick **This device** to see the laptop's own usage. The choice is remembered.

If the laptop is not paired yet, get a code with `orca pair` on the desktop and add it on the laptop.

The desktop writes its dashboard to the plugin's log in Orca's memory, at most every 15 seconds, and the laptop reads that log over the existing Orca pairing. This has a few effects:

- The laptop can lag up to about 30 seconds behind, and it cannot make the desktop refresh its quotas.
- Anyone who can read the plugin log on the desktop, including paired computers with full access, can read what the dashboard shows, such as session titles, project names and account emails. To stop this, switch off **Share usage with paired computers** in the plugin settings on the desktop.
- The **All** period appears once it has been opened on the desktop.
- If the host goes offline or stops sharing, the panel keeps the last data and says so. A headless `orca serve` host cannot share, because it does not run plugins. Terminals on the host cannot be focused from the laptop.

## Features

- Compact 4-tab navigation (**Live**, **Sessions**, **Stats** with Today/Week/Month switcher, and **Quotas**) with a slim sticky tab bar and de-carded hairline telemetry layouts (`1px` dividers, `2px` left status/agent accent rails, `tabular-nums` alignment, and native light/dark Orca themes) engineered for 360px sidebars.
- Frameless **Live Race** asphalt track with top-down F1 formula race car SVGs, miniature F1 subagent wingmen (up to 3 + `+N` overflow badge, racing by combined squad TPS), distinct `working`, `thinking`, `waiting`, and `blocked` indicators, a data-driven 4-phase checkered finish animation (`boost` → `flash` → `coast` → `fadeout`, respecting `prefers-reduced-motion` and hidden tabs), dedicated scale ruler below the track, deterministic 6-tone **Orcabot** attribution and text-underline spotlight/filter strip with bidirectional hover highlight and `Escape` reset, and full 6-locale labels.
- Asymmetric frameless Live Hero telemetry (Live TPS with inline waveform, Active/Today cost, Active Tokens & Cache %) plus live output and input 60-second waveforms with inline back navigation.
- Chart-first day, week, and month **Stats** summaries with a 50/50 **Token Mix** / **Source Mix** split band and horizontal ranked **Agent**, **Model**, **Project**, and progressive-disclosure **Orcabot** breakdowns (with dynamic headings).
- Honest 3-state usage source provenance attribution (`Orca`, `External` with concrete client labels such as `Codex App`, `AGY IDE`, `VS Code`, and `External CLI`, and `CLI` for shared-folder historical terminal sessions) with an instant **Stats** source filter (`All` / `Orca` / `External & CLI`), 3-color breakdown bars and tooltips on mixed rows (keeping 100% Orca views quiet), and subtle source badges on non-Orca **Live** and **Sessions** rows — using zero additional permissions or capabilities.
- Inline **Cache hit rate** (`Cache XX%`, highlighted below 50%) across Live rows, Live I/O detail, Sessions history, and Stats summaries.
- Claude Code, Codex, Gemini CLI, and Antigravity transcript parsing with provider logos and reasoning effort metadata.
- Antigravity background task tracking: Live rows keep sessions `working` while background tasks run and display a compact command strip with live elapsed time, with the full task list in the I/O detail view.
- Nested subagent rows under parent sessions with parent status elevation while child subagents are active, unified status groups, and cost-focused **Sessions** history with **All** / **Worktree** scope toggle, **Newest** (`TODAY` / `EARLIER` time groups) / **Cost** sorting, non-truncating relative timestamps, and **Orcabot** attribution.
- Orca agent and terminal titles from the host API, with decoupled Live row interactions: clicking a row opens its I/O detail view, while a dedicated `↗` button focuses the linked terminal.
- Current model labels and provider-aware USD estimates (showing `—` when a model rate is unavailable and `$x.xx*` when an aggregate includes unpriced usage, with mixed-source breakdown bars falling back to token share when cost coverage is incomplete), with one-click pricing sync in the footer.
- Frameless **Quotas** tab with unified compact horizontal 240° micro-arc gauges for 5-hour and weekly (7-day) limits across Codex, Antigravity (Gemini and Claude/GPT model pools, or a `Local only` view with 5h/7d sparkbars, 7d model mix breakdown, and cache hit rate when official pools are unavailable), and Claude, paired with separated local rolling 5h/7d token/USD usage and collapsible multi-account rows.
- Instant in-memory snapshot rendering on sidebar open (with non-blocking background staleness/focus refresh and full-scan manual Refresh), backed by memoized model pricing, a non-blocking two-phase background startup scan with time-sliced `.jsonl` reading, and a budgeted history cache (kept within Orca's 256 KiB single-key plugin storage limit via a 240 KiB cap, exponential backoff, circuit breaker, and helper/0-turn skip markers) so large transcript histories load without stalling activation or live telemetry.
- Status-bar summary with quota waterlines in the tooltip, a compact quota badge appended when `quotaAlertPercent` triggers, and unified warning/danger severity thresholds synced across the status bar and Quotas dashboard gauges (plus configurable daily spend warnings).
- Online pricing refresh from OpenRouter and models.dev covering Anthropic, OpenAI, Google, and DeepSeek models (including Vertex, Bedrock, and `openai-codex` gateway IDs), with offline built-in rates and honest unavailable-cost indicators (`—` / `$x.xx*`).
- Localized panel UI in Traditional Chinese, Simplified Chinese, English, Japanese, Korean, and Czech.
- Light and dark Orca themes.

## Reading Live TPS

**Live TPS** adds up the output rates of individual agents and subagents across
workspaces. Each card shows that session's own output. When a parent is waiting
for a child, expand the group to see which session is producing tokens. Every
session contributing to the total has a card, even when the recent list exceeds
12 entries.

The current rate uses the last 8 seconds of reported usage. A working agent can
show 0 tok/s between usage reports. A finished session shows 0 tok/s and keeps
its average generation rate. In the I/O detail view, the curves show the last
60 seconds of reported input and output.

## Views

These compact sidebar captures show the full navigation set and the status-bar summary:

| View | Screenshot |
| --- | --- |
| Live overview | ![Live overview](assets/user-live-overview.png) |
| Sessions | ![Sessions](assets/user-sessions.png) |
| Today | ![Today](assets/user-today.png) |
| Week | ![Week](assets/user-week.png) |
| Month | ![Month](assets/user-month.png) |
| Quotas | ![Quotas](assets/user-quotas.png) |
| Status bar | ![Status bar](assets/user-status-bar.png) |

All screenshots, here and in the listing, are the plugin's own interface drawn with sample data.

## Data access and privacy

The worker reads agent-owned transcripts and model settings in read-only mode.
Depending on which agents are installed, the paths include:

- Claude Code: `~/.claude/projects/**/*.jsonl` and `~/.claude/settings.json`.
- Codex: `~/.codex/sessions/**/*.jsonl` and `~/.codex/config.toml`.
- Gemini CLI: `~/.gemini/tmp/**/chats/session-*.json` and `~/.gemini/settings.json`.
- Antigravity: `~/.gemini/antigravity*/brain/**`, `~/.gemini/antigravity-cli/sessions/*/brain/**`, `<Orca data>/agy-sessions/*/brain/**`, `<Orca data>/antigravity-chat/**`, and `<Orca data>/antigravity-accounts/*/**`.
- Orca-managed Codex homes under `<Orca data>/codex-runtime-home/` and
  `<Orca data>/codex-accounts/`, for their Codex transcripts and model settings.

Token Meter uses Orca's public workspace, agent, and terminal APIs for status,
workspace selection, and terminal focus. The `history:read` permission lets
`agent.listSessions` supply recent conversation titles and workspace assignments.
Per-turn usage, TPS, costs, and subagent relationships come from the agent's own
files. When Orca cannot supply a session match, the session uses its transcript
metadata. Terminal focus is available when the host supplies a terminal linked
to the session. Token Meter reads local tab labels from the Orca CLI's public
terminal layout and matches them by terminal handle, and resolves local Orcabot
worktree attribution via `orca worktree ps` with a 60-second cache. Custom Codex and Claude
homes are discovered through `CODEX_HOME` and `CLAUDE_CONFIG_DIR` when those
variables are available to the plugin worker.
To read quota windows and pool usage, Token Meter also runs
`orca account list --json` with a five-minute cache (plus up to three bounded
warm-up retries at 12s, 18s, and 25s right after Orca starts when a provider's
initial quota snapshot is still warming up). On Windows, it uses Orca's
bundled CLI unless `ORCA_BIN` is set. If the worker has neither `APPDATA` nor
`ORCA_USER_DATA_PATH`, the CLI uses the user's default roaming app data folder.

The settings files are parsed only for model and account-home metadata. Token Meter uses local paths and `orca account list --json` output internally to display quotas and match sessions, and does not modify accounts or transmit credentials, emails, prompts, responses, transcript contents, or local paths.

Token Meter writes this computer's dashboard, which includes session titles, workspace paths and account emails, to its own plugin log in Orca's memory. Paired computers read it with `orca plugin logs --environment <host>` over Orca's existing pairing connection, and nothing is sent anywhere else. Switch off **Share usage with paired computers** to stop writing it.

The only requests to third parties are public pricing reads from:

- `https://openrouter.ai/api/v1/models`
- `https://models.dev/api.json`

Transcript contents, prompts, responses, and local paths are not sent to those endpoints. Token Meter has no analytics, telemetry, advertising, or account sign-in flow.

## Settings

| Setting | Default | Description |
| --- | ---: | --- |
| Live pricing sync interval | 6 hours | How often online model rates are refreshed. |
| Live transcript refresh interval | 2 seconds | How often active transcripts are tailed. |
| Daily spend warning threshold | $0 (off) | Highlights the status bar in danger tone when today's estimated spend reaches this USD amount. |
| Quota warning threshold | 85% | Highlights the status bar in warning/danger tone, appends a compact quota badge to the status bar when triggered, and syncs Quotas dashboard gauge severity thresholds when any provider 5h or weekly quota reaches this percentage (0 = off). |
| Time zone of the usage records | System time | Counts and shows days, hours and months in system time or Beijing time. Months already frozen in All time keep the time zone they were frozen in. |
| Track Claude Code / Codex / Antigravity / Gemini CLI | on | Per-agent switch. When off, the agent's transcripts and settings are not read, its already loaded sessions are removed from the plugin's history cache (rebuilt from the transcripts when it is switched back on), and it is not shown (Live, Sessions, Stats, Quotas, open detail). Two Orca calls cannot be filtered by agent and stay shared: Orca's session history list (`agent.listSessions`) is still requested while any agent is on, and rows of switched-off agents are discarded before they are stored (the request is skipped when every agent is off). Orca's `account list --json` is a single call that returns every provider together with its rate limits (the per-agent form has none), so it still runs while any quota provider is on; the switched-off provider's part is discarded and never cached, and a cache written earlier is rewritten at startup (deleted when every provider is off). Once every quota provider is off the call is skipped and the Quotas tab says so. |

## Development

```bash
orca plugin dev watch .
orca plugin validate .
orca plugin test .
```

The plugin requires Orca `>=1.4.259`.

## Releases

Pass the next unused version to the release script. Add `--dry-run` to preview
the release without publishing it.

```text
scripts/publish-plugin.sh <version> [--dry-run]
```

The script updates the manifest, validates and tests the plugin, and pushes
`main` and the matching `vX.Y.Z` tag. Orca's community catalog lists new tags
automatically because the repository has the `orca-plugin` topic. Check the
listing at <https://orca.dev/plugins/Liwiec/token-meter>.

## License

MIT
