import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { NoopAdapter, type MessageAdapter } from "./adapters.js";
import { type DB, getSetting, openDb } from "./db.js";
import { SlackAdapter } from "./slack.js";
import type { ToolContext } from "./tools/common.js";
import { registerConfigTools } from "./tools/config.js";
import { registerDailyTools } from "./tools/daily.js";
import { registerHistoryTools } from "./tools/history.js";
import { registerProvisioningTools } from "./tools/provisioning.js";
import { registerRosterTools } from "./tools/roster.js";

export interface BuildOptions {
  db?: DB;
  adapter?: MessageAdapter;
  actor?: string;
}

/**
 * Choose a messaging adapter from the environment. Without Slack credentials
 * we fall back to a no-op so the rest of the server stays usable (and testable)
 * rather than failing at startup.
 */
export function buildAdapter(db: DB): MessageAdapter {
  const token = process.env.SLACK_BOT_TOKEN;
  const channel = process.env.SLACK_CHANNEL_ID || getSetting(db, "slack_channel");
  if (!token || !channel) return new NoopAdapter();
  return new SlackAdapter({
    token,
    channel,
    adminUserId: getSetting(db, "admin_slack_user_id") || undefined,
  });
}

export function createServer(opts: BuildOptions = {}): { server: McpServer; ctx: ToolContext } {
  const db = opts.db ?? openDb();
  const adapter = opts.adapter ?? buildAdapter(db);
  const ctx: ToolContext = { db, adapter, actor: opts.actor ?? "mcp_client" };

  const server = new McpServer(
    { name: "lunchbell", version: "0.1.0" },
    {
      capabilities: { tools: {} },
      instructions:
        "Lunch Bell owns the company's daily group lunch order: restaurant rotation, budgets, the " +
        "queue of pre-created group-order links, and Slack posting.\n\n" +
        "Two workflows:\n" +
        "1. PROVISIONING (supervised, ~2×/week): call lunchbell_get_provisioning_plan, then for each " +
        "entry create the group order in the admin's logged-in browser and file the link with " +
        "lunchbell_record_link. Budgets cannot be changed after a DoorDash cart is created — set them " +
        "correctly the first time. If a store won't cooperate, call lunchbell_report_provisioning_issue " +
        "and use the replacement it returns.\n" +
        "2. DAILY (automated): call lunchbell_get_daily_post, and if it returns action='post', follow " +
        "with lunchbell_post_to_slack. Both are safe to call twice.\n\n" +
        "Call lunchbell_get_status first when you need to know where things stand.",
    },
  );

  registerRosterTools(server, ctx);
  registerConfigTools(server, ctx);
  registerProvisioningTools(server, ctx);
  registerDailyTools(server, ctx);
  registerHistoryTools(server, ctx);

  return { server, ctx };
}
