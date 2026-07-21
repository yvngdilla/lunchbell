# Lunch Bell MCP

An MCP server that owns the company's daily group lunch order: restaurant rotation, per-person budgets, the queue of pre-created group-order links, Slack posting, and history.

This is the **Phase 1 prototype** from the spec — the core MCP plus the provisioning tools. It contains no browser automation and holds no DoorDash or Uber Eats credentials. Creating a group order happens in the admin's own logged-in browser, driven by a separate agent session that calls the tools here.

## How it works

The design move is separating **link creation** from **link posting**.

- **Provisioning** (supervised, ~2×/week, ~5 min): an agent with browser access asks for a plan, creates the group orders in the admin's browser, and files the links back. Group orders can be scheduled up to 4 days ahead, which is what makes batching possible.
- **Daily posting** (unattended): a scheduled task calls two tools each weekday morning. No admin machine involved.

```
provisioning session          every weekday morning
────────────────────          ─────────────────────
get_provisioning_plan   →     get_daily_post
   (create in browser)           ↓ action == 'post'
record_link             →     post_to_slack
```

## Quick start

```bash
npm install
npm run build
npm test

npm run seed          # 8 restaurants, 3 weeks of history, a deliberately shallow queue
npm run inspect       # MCP Inspector over stdio
```

The server runs without Slack credentials — it falls back to a no-op adapter, so every tool is callable and nothing gets posted. That's the right mode for exploring in Inspector.

## Configuration

All via environment variables (see `.env.example`):

| Variable | Required | Purpose |
|---|---|---|
| `LUNCHBELL_DB_PATH` | no | SQLite path. Default `./lunchbell.db`. Use an absolute path on a persistent volume in production. |
| `LUNCHBELL_BEARER_TOKEN` | **HTTP mode** | Bearer token for `/mcp`. The server refuses to start in HTTP mode without it. |
| `SLACK_BOT_TOKEN` | for posting | Bot token (`xoxb-…`). |
| `SLACK_CHANNEL_ID` | for posting | Target channel id (`C0…`). |
| `LUNCHBELL_TZ` | no | Timezone for a *fresh* database. Default `America/Los_Angeles`. |
| `LUNCHBELL_TRANSPORT` | no | `stdio` (default) or `http`. |
| `PORT` | no | HTTP listen port. Default 3000. |

Once the database exists, the `timezone` setting inside it takes precedence over `LUNCHBELL_TZ`. Change it with `lunchbell_set_setting`, not the env var.

Program settings live in the `settings` table and are edited through `lunchbell_set_setting`:

| Key | Default | Meaning |
|---|---|---|
| `rotation_policy` | `weighted_random` | `round_robin`, `weighted_random`, or `manual_queue`. |
| `no_repeat_days` | `7` | Don't reuse a restaurant within this many days. |
| `provisioning_horizon_days` | `4` | How far ahead to plan (1–14). The effective horizon is clamped to the tightest `platform_caps.max_preorder_days` among platforms on the active roster. |
| `low_queue_threshold` | `2` | Warn below this many covered business days. |
| `skip_dates` | `[]` | JSON array of `YYYY-MM-DD` holidays/offsites. |
| `manual_queue` | `[]` | Restaurant ids to consume in order under `manual_queue`. |
| `slack_channel` | — | Fallback if `SLACK_CHANNEL_ID` isn't set. |
| `admin_slack_user_id` | — | Who gets DM'd on alerts. Falls back to the main channel. |

## Slack app setup

1. Create an app at <https://api.slack.com/apps> → **From scratch**.
2. **OAuth & Permissions** → Bot Token Scopes: `chat:write` and `chat:write.public`.
3. Install to workspace, copy the Bot User OAuth Token (`xoxb-…`) into `SLACK_BOT_TOKEN`.
4. Copy the target channel's ID (channel → View channel details → bottom of the About tab) into `SLACK_CHANNEL_ID`.
5. `chat:write.public` lets the bot post to public channels without being invited. For a **private** channel you must still invite it: `/invite @Lunch Bell`.

Manifest equivalent:

```yaml
display_information:
  name: Lunch Bell
  description: Posts the daily group lunch order link
features:
  bot_user:
    display_name: Lunch Bell
    always_online: false
oauth_config:
  scopes:
    bot:
      - chat:write
      - chat:write.public
settings:
  org_deploy_enabled: false
  socket_mode_enabled: false
```

Reminders use `chat.scheduleMessage`, scheduled at post time. They fire from Slack's side, so they survive the server going down mid-day.

## Tools

**Roster & config**

| Tool | Purpose |
|---|---|
| `lunchbell_add_restaurant` | Add to the roster. |
| `lunchbell_update_restaurant` | Edit any field; `active=false` to retire (never deletes). |
| `lunchbell_list_restaurants` | Roster with effective budgets and staleness. |
| `lunchbell_set_meal_config` | Budget, post time, cutoff, reminder lead per meal. |
| `lunchbell_set_setting` | Program settings (validated). |
| `lunchbell_set_platform_caps` | Record what a platform actually allows (pre-order window, budget mutability) — Phase 0 findings land here as data. |
| `lunchbell_get_status` | One-call dashboard. **Start here.** |

**Provisioning**

| Tool | Purpose |
|---|---|
| `lunchbell_get_provisioning_plan` | The work list: restaurant, day, budget, checklist. |
| `lunchbell_record_link` | File a created link. Validates URL and budget. |
| `lunchbell_report_provisioning_issue` | Report a failure, get a replacement pick. |
| `lunchbell_reroll_pick` | "Not Thai again" — replan one day. |
| `lunchbell_cancel_link` | Invalidate a queued link. |

**Daily**

| Tool | Purpose |
|---|---|
| `lunchbell_get_daily_post` | Decide: `post` / `skip` / `alert_admin` / `already_posted`. |
| `lunchbell_post_to_slack` | Post + schedule reminder. Idempotent. |
| `lunchbell_skip_today` | Cancel today; deletes the scheduled reminder. |

**History**

| Tool | Purpose |
|---|---|
| `lunchbell_get_history` | Paginated, filterable history. |
| `lunchbell_get_rotation_stats` | Frequency, staleness, upcoming picks. |

## Registering with Claude

**Local (stdio)** — `claude_desktop_config.json`, or `claude mcp add`:

```json
{
  "mcpServers": {
    "lunchbell": {
      "command": "node",
      "args": ["/absolute/path/to/lunchbell/dist/src/index.js"],
      "env": {
        "LUNCHBELL_DB_PATH": "/absolute/path/to/lunchbell.db",
        "SLACK_BOT_TOKEN": "xoxb-…",
        "SLACK_CHANNEL_ID": "C0…"
      }
    }
  }
}
```

**Hosted (HTTP)** — add as a custom connector pointing at `https://your-host/mcp`, with header `Authorization: Bearer <LUNCHBELL_BEARER_TOKEN>`.

## Deploying

Any always-on Node host works (Fly.io, Railway, a box you already run). Requirements:

- Node 20+.
- A **persistent volume** for the SQLite file — an ephemeral filesystem loses the queue and history on every deploy. Point `LUNCHBELL_DB_PATH` at it.
- `LUNCHBELL_BEARER_TOKEN` set, or the server won't start in HTTP mode.

```bash
npm ci && npm run build
LUNCHBELL_TRANSPORT=http node dist/src/index.js
```

`GET /health` returns liveness and which adapter is active. `POST /mcp` is the MCP endpoint; it requires the bearer token and rejects `GET`/`DELETE` (the transport runs stateless, so there's no session stream to attach to).

`better-sqlite3` is a native module — build on the same platform you deploy to, or let the host run `npm ci` during its build step.

### The morning scheduled task

Weekdays around 8:30am PT, pointed at the hosted server:

> Call `lunchbell_get_daily_post`. If it returns `action: "post"`, call `lunchbell_post_to_slack`. If it returns `action: "alert_admin"`, tell me what's wrong. Otherwise do nothing.

Both tools are safe to call twice — a duplicate run posts nothing.

## Design notes

**Idempotency is enforced in the database, not by checking first.** A partial unique index allows only one `posted` history row per `(date, meal)`. `post_to_slack` claims the day by inserting that row *before* calling Slack; a concurrent second run loses the insert and returns `already_posted`. If Slack then fails, the claim is rolled back and a `failed` row is recorded, so a retry can still succeed. A second partial unique index allows only one live link per `(date, meal)`, so a double provisioning run can't stack two group orders onto one lunch.

**Budgets are immutable after creation.** DoorDash fixes the per-person budget when the cart is created. `record_link` compares what you actually set against the plan and hard-errors on a mismatch, naming both ways out — recreate the order, or re-call with `confirm_budget_change=true`. This is the one mistake that costs a full re-do, so it's worth the friction.

**Rotation is pure.** `src/rotation.ts` takes a roster snapshot and returns picks, with randomness injected. The no-repeat window is enforced against both real history and earlier picks in the same run — otherwise a 4-day plan cheerfully schedules Thai twice.

**Messaging is behind an interface.** Core logic imports `MessageAdapter`, never Slack. Discord and WhatsApp slot in behind it. `NoopAdapter` records calls instead of sending, which is what lets the daily state machine be tested offline.

## Known limits

- `skip_today` doesn't delete the Slack message that already went out — it cancels the reminder and frees the link. Post a follow-up if people have seen it.
- `cancel_link` only updates Lunch Bell. The group order still exists on the platform until you cancel it there too.
- Link-idle validity is **unverified** (spec §10, Phase 0): DoorDash documents 4-day pre-orders, but not how a link behaves sitting unopened for days. Validate this empirically before trusting a deep queue.
- No health check on the link before posting. A dead link posts as-is.
- `npm audit` reports a moderate advisory in `@hono/node-server`, reached transitively through the MCP SDK. It's a path-traversal in `serve-static` on Windows; this server doesn't serve static files and doesn't use that code path.

## Not built (per spec §11)

Browser automation, `dd-cli`, Discord/WhatsApp adapters, per-employee order tracking, multi-tenant support, auth beyond the single bearer token, hosting automation.

## Layout

```
src/
  index.ts       entry: stdio + HTTP transports, bearer auth
  server.ts      MCP server, tool registration, adapter selection
  db.ts          schema + settings helpers
  dates.ts       timezone-aware calendar helpers
  rotation.ts    rotation engine (pure)
  queue.ts       link queue + planning
  daily.ts       daily state machine
  adapters.ts    MessageAdapter interface + NoopAdapter
  slack.ts       SlackAdapter, Block Kit
  tools/         one file per tool group
test/            vitest: rotation, queue, dates, daily, tool surface
evals/eval.xml   10 read-only eval questions
seed.ts          seed script
```
