/**
 * Messaging adapter boundary. Core logic never imports Slack directly — it
 * talks to this interface, so Discord/WhatsApp can land later without touching
 * rotation, queue, or the daily state machine.
 */

export interface PostResult {
  /** Provider message id (Slack: the `ts`). */
  messageId: string;
  channel: string;
  permalink?: string;
}

export interface ScheduleResult {
  scheduledMessageId: string;
  postAtEpochSeconds: number;
}

export interface OrderPostContext {
  restaurantName: string;
  cuisineTags: string[];
  budgetCents: number;
  cutoffTimeLocal: string; // HH:MM
  groupOrderUrl: string;
  date: string; // YYYY-MM-DD
  meal: string;
  /** Optional teaser for tomorrow, e.g. "Sushi Ren". */
  tomorrowPick?: string | null;
}

export interface MessageAdapter {
  readonly name: string;
  /** Whether the adapter is configured well enough to actually send. */
  isConfigured(): boolean;
  post(ctx: OrderPostContext, overrideText?: string): Promise<PostResult>;
  scheduleReminder(args: {
    threadId: string;
    postAtEpochSeconds: number;
    text: string;
  }): Promise<ScheduleResult>;
  cancelReminder(scheduledMessageId: string): Promise<void>;
  alertAdmin(text: string): Promise<void>;
}

/**
 * Records calls instead of sending. Used by tests and by any environment
 * without a Slack token, so the daily state machine stays exercisable offline.
 */
export class NoopAdapter implements MessageAdapter {
  readonly name = "noop";
  readonly posts: OrderPostContext[] = [];
  readonly reminders: { threadId: string; postAtEpochSeconds: number; text: string }[] = [];
  readonly alerts: string[] = [];
  readonly cancelled: string[] = [];
  private counter = 0;

  isConfigured(): boolean {
    return true;
  }

  async post(ctx: OrderPostContext): Promise<PostResult> {
    this.posts.push(ctx);
    this.counter += 1;
    return { messageId: `noop.${this.counter}`, channel: "noop-channel" };
  }

  async scheduleReminder(args: {
    threadId: string;
    postAtEpochSeconds: number;
    text: string;
  }): Promise<ScheduleResult> {
    this.reminders.push(args);
    this.counter += 1;
    return {
      scheduledMessageId: `noop.sched.${this.counter}`,
      postAtEpochSeconds: args.postAtEpochSeconds,
    };
  }

  async cancelReminder(scheduledMessageId: string): Promise<void> {
    this.cancelled.push(scheduledMessageId);
  }

  async alertAdmin(text: string): Promise<void> {
    this.alerts.push(text);
  }
}
