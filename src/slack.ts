import { WebClient, type KnownBlock } from "@slack/web-api";
import type {
  MessageAdapter,
  OrderPostContext,
  PostResult,
  ScheduleResult,
} from "./adapters.js";
import { formatMoney } from "./db.js";
import { formatDateHuman, formatTime12h } from "./dates.js";

export interface SlackAdapterOptions {
  token: string;
  channel: string;
  /** Slack user id for admin DMs; falls back to the main channel when unset. */
  adminUserId?: string;
  client?: WebClient;
}

const RETRYABLE = new Set(["rate_limited", "ratelimited", "service_unavailable", "internal_error"]);

export class SlackAdapter implements MessageAdapter {
  readonly name = "slack";
  private client: WebClient;
  private channel: string;
  private adminUserId?: string;

  constructor(opts: SlackAdapterOptions) {
    this.client = opts.client ?? new WebClient(opts.token);
    this.channel = opts.channel;
    this.adminUserId = opts.adminUserId || undefined;
  }

  isConfigured(): boolean {
    return Boolean(this.channel);
  }

  async post(ctx: OrderPostContext, overrideText?: string): Promise<PostResult> {
    const text = overrideText ?? fallbackText(ctx);
    const res = await withRetry(() =>
      this.client.chat.postMessage({
        channel: this.channel,
        text, // notification + accessibility fallback for the blocks below
        // An override is plain text by intent — don't pair it with rich blocks,
        // which would win in the client and hide the override entirely.
        ...(overrideText ? {} : { blocks: buildBlocks(ctx) as KnownBlock[] }),
        unfurl_links: false,
      }),
    );
    if (!res.ts) throw new Error("Slack accepted the post but returned no message ts.");
    return { messageId: res.ts, channel: String(res.channel ?? this.channel) };
  }

  async scheduleReminder(args: {
    threadId: string;
    postAtEpochSeconds: number;
    text: string;
  }): Promise<ScheduleResult> {
    // Slack rejects post_at in the past; a same-morning provision can legitimately
    // land inside the reminder window, so treat that as "no reminder" not an error.
    const nowSec = Math.floor(Date.now() / 1000);
    if (args.postAtEpochSeconds <= nowSec + 60) {
      throw new ReminderTooSoonError(
        `Reminder time is already past (or within a minute). Cutoff may have been set for earlier today.`,
      );
    }
    const res = await withRetry(() =>
      this.client.chat.scheduleMessage({
        channel: this.channel,
        post_at: args.postAtEpochSeconds,
        text: args.text,
        thread_ts: args.threadId,
      }),
    );
    if (!res.scheduled_message_id) {
      throw new Error("Slack accepted the schedule but returned no scheduled_message_id.");
    }
    return {
      scheduledMessageId: String(res.scheduled_message_id),
      postAtEpochSeconds: args.postAtEpochSeconds,
    };
  }

  async cancelReminder(scheduledMessageId: string): Promise<void> {
    try {
      await this.client.chat.deleteScheduledMessage({
        channel: this.channel,
        scheduled_message_id: scheduledMessageId,
      });
    } catch (err) {
      // Already fired or already deleted is the desired end state either way.
      const code = slackErrorCode(err);
      if (code === "invalid_scheduled_message_id") return;
      throw err;
    }
  }

  async alertAdmin(text: string): Promise<void> {
    const target = this.adminUserId ?? this.channel;
    await withRetry(() =>
      this.client.chat.postMessage({ channel: target, text: `:warning: Lunch Bell — ${text}` }),
    );
  }
}

export class ReminderTooSoonError extends Error {}

function slackErrorCode(err: unknown): string | undefined {
  const data = (err as { data?: { error?: string } })?.data;
  return data?.error;
}

async function withRetry<T>(fn: () => Promise<T>, attempts = 3): Promise<T> {
  let lastErr: unknown;
  for (let i = 0; i < attempts; i++) {
    try {
      return await fn();
    } catch (err) {
      lastErr = err;
      const code = slackErrorCode(err);
      if (code && !RETRYABLE.has(code)) throw err;
      if (i < attempts - 1) {
        await new Promise((r) => setTimeout(r, 500 * 2 ** i));
      }
    }
  }
  throw lastErr;
}

export function fallbackText(ctx: OrderPostContext): string {
  return `🍜 Today's ${ctx.meal}: ${ctx.restaurantName} — ${formatMoney(
    ctx.budgetCents,
  )}/person, order by ${formatTime12h(ctx.cutoffTimeLocal)}. ${ctx.groupOrderUrl}`;
}

export function buildBlocks(ctx: OrderPostContext): unknown[] {
  const tags = ctx.cuisineTags.length ? ctx.cuisineTags.map((t) => `\`${t}\``).join(" · ") : null;

  const blocks: unknown[] = [
    {
      type: "header",
      text: { type: "plain_text", text: `🍜 ${ctx.restaurantName}`, emoji: true },
    },
    {
      type: "section",
      fields: [
        { type: "mrkdwn", text: `*Budget*\n${formatMoney(ctx.budgetCents)} per person` },
        { type: "mrkdwn", text: `*Order by*\n${formatTime12h(ctx.cutoffTimeLocal)}` },
      ],
    },
    {
      type: "actions",
      elements: [
        {
          type: "button",
          style: "primary",
          text: { type: "plain_text", text: "Join the group order", emoji: true },
          url: ctx.groupOrderUrl,
          action_id: "lunchbell_join_order",
        },
      ],
    },
  ];

  const contextParts = [formatDateHuman(ctx.date)];
  if (tags) contextParts.push(tags);
  if (ctx.tomorrowPick) contextParts.push(`Tomorrow: *${ctx.tomorrowPick}*`);
  blocks.push({
    type: "context",
    elements: [{ type: "mrkdwn", text: contextParts.join("  ·  ") }],
  });

  return blocks;
}

export function reminderText(minutesLeft: number): string {
  return `<!here> ${minutesLeft} minutes left to get your lunch order in.`;
}
