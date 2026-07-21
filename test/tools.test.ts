/**
 * End-to-end through the real MCP tool surface: an in-memory client talking to
 * the registered server. This is what proves the tools are wired, validated,
 * and return structured content — not just that the underlying modules work.
 */

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { beforeEach, describe, expect, it } from "vitest";
import { NoopAdapter } from "../src/adapters.js";
import { type DB, setSetting } from "../src/db.js";
import { createServer } from "../src/server.js";
import { addRestaurant, testDb, TUE } from "./helpers.js";

interface CallResult {
  isError?: boolean;
  structuredContent?: Record<string, any>;
  content: { type: string; text: string }[];
}

/** A far-future weekday, so date-dependent assertions never drift into a weekend. */
const FUTURE_MONDAY = "2099-01-05";

async function connect(db: DB, adapter: NoopAdapter) {
  const { server } = createServer({ db, adapter, actor: "test" });
  const client = new Client({ name: "test-client", version: "1.0.0" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);

  const call = async (name: string, args: Record<string, unknown> = {}): Promise<CallResult> =>
    (await client.callTool({ name, arguments: args })) as unknown as CallResult;

  return { client, call };
}

describe("MCP tool surface", () => {
  let db: DB;
  let adapter: NoopAdapter;

  beforeEach(() => {
    db = testDb();
    adapter = new NoopAdapter();
  });

  it("exposes every documented tool with annotations and schemas", async () => {
    const { client } = await connect(db, adapter);
    const { tools } = await client.listTools();
    const names = tools.map((t) => t.name).sort();

    expect(names).toEqual(
      [
        "lunchbell_add_restaurant",
        "lunchbell_cancel_link",
        "lunchbell_get_daily_post",
        "lunchbell_get_history",
        "lunchbell_get_provisioning_plan",
        "lunchbell_get_rotation_stats",
        "lunchbell_get_status",
        "lunchbell_list_restaurants",
        "lunchbell_post_to_slack",
        "lunchbell_record_link",
        "lunchbell_report_provisioning_issue",
        "lunchbell_reroll_pick",
        "lunchbell_set_meal_config",
        "lunchbell_set_platform_caps",
        "lunchbell_set_setting",
        "lunchbell_skip_today",
        "lunchbell_update_restaurant",
      ].sort(),
    );

    for (const t of tools) {
      expect(t.description, `${t.name} needs a description`).toBeTruthy();
      expect(t.annotations, `${t.name} needs annotations`).toBeDefined();
      expect(t.outputSchema, `${t.name} needs an output schema`).toBeDefined();
    }

    // Read-only tools must be marked as such so clients can reason about them.
    const readOnly = tools.filter((t) => t.annotations?.readOnlyHint).map((t) => t.name);
    expect(readOnly).toContain("lunchbell_get_status");
    expect(readOnly).toContain("lunchbell_get_daily_post");
    expect(readOnly).toContain("lunchbell_get_provisioning_plan");
    expect(readOnly).not.toContain("lunchbell_post_to_slack");
  });

  it("runs the full provision → post → status flow", async () => {
    const { call } = await connect(db, adapter);

    for (const name of ["Thai Basil", "Sushi Ren", "Taco Loco", "Pho House", "Pizza Nova"]) {
      const res = await call("lunchbell_add_restaurant", {
        name,
        platform: "doordash",
        store_url: `https://www.doordash.com/store/${encodeURIComponent(name)}`,
        cuisine_tags: ["test"],
      });
      expect(res.isError).toBeFalsy();
    }

    const plan = await call("lunchbell_get_provisioning_plan", {});
    expect(plan.isError).toBeFalsy();
    const entries = plan.structuredContent!.entries as any[];
    expect(entries.length).toBeGreaterThan(0);
    // No restaurant should appear twice in one plan with a 7-day no-repeat window.
    expect(new Set(entries.map((e) => e.restaurant_id)).size).toBe(entries.length);
    expect(entries[0].checklist.length).toBeGreaterThan(0);
    expect(entries[0].budget_cents).toBe(2000);

    const first = entries[0];
    const recorded = await call("lunchbell_record_link", {
      target_date: first.target_date,
      restaurant_id_or_name: first.restaurant_id,
      group_order_url: "https://www.doordash.com/group-order/test-abc",
      budget_cents: first.budget_cents,
    });
    expect(recorded.isError).toBeFalsy();
    expect(recorded.structuredContent!.link.status).toBe("queued");

    const daily = await call("lunchbell_get_daily_post", { date: first.target_date });
    expect(daily.structuredContent!.action).toBe("post");
    expect(daily.structuredContent!.link.url).toBe("https://www.doordash.com/group-order/test-abc");

    const posted = await call("lunchbell_post_to_slack", { date: first.target_date });
    expect(posted.isError).toBeFalsy();
    expect(posted.structuredContent!.status).toBe("posted");
    expect(adapter.posts).toHaveLength(1);

    // Calling the driver twice must not produce a second Slack message.
    const again = await call("lunchbell_get_daily_post", { date: first.target_date });
    expect(again.structuredContent!.action).toBe("already_posted");
    const repost = await call("lunchbell_post_to_slack", { date: first.target_date });
    expect(repost.structuredContent!.status).toBe("already_posted");
    expect(adapter.posts).toHaveLength(1);

    const status = await call("lunchbell_get_status", {});
    expect(status.structuredContent!.queue.covered_dates).not.toContain(first.target_date);
    const history = await call("lunchbell_get_history", { outcome: "posted" });
    expect(history.structuredContent!.total_matching).toBe(1);
  });

  it("rejects a budget mismatch with an actionable error, and accepts it on confirm", async () => {
    const { call } = await connect(db, adapter);
    const r = addRestaurant(db, "Thai Basil");

    const bad = await call("lunchbell_record_link", {
      target_date: FUTURE_MONDAY,
      restaurant_id_or_name: r,
      group_order_url: "https://www.doordash.com/group-order/x",
      budget_cents: 2200,
    });
    expect(bad.isError).toBe(true);
    // The error must name both the conflict and the two ways out.
    expect(bad.content[0].text).toMatch(/cannot be edited after creation/i);
    expect(bad.content[0].text).toMatch(/confirm_budget_change=true/);

    const good = await call("lunchbell_record_link", {
      target_date: FUTURE_MONDAY,
      restaurant_id_or_name: r,
      group_order_url: "https://www.doordash.com/group-order/x",
      budget_cents: 2200,
      confirm_budget_change: true,
    });
    expect(good.isError).toBeFalsy();
    expect(good.structuredContent!.link.budget_cents).toBe(2200);
  });

  it("rejects a link whose URL doesn't match the restaurant's platform", async () => {
    const { call } = await connect(db, adapter);
    const r = addRestaurant(db, "Thai Basil", { platform: "doordash" });
    const res = await call("lunchbell_record_link", {
      target_date: FUTURE_MONDAY,
      restaurant_id_or_name: r,
      group_order_url: "https://www.ubereats.com/group/xyz",
      budget_cents: 2000,
    });
    expect(res.isError).toBe(true);
    expect(res.content[0].text).toMatch(/doesn't look like a doordash link/i);
  });

  it("refuses a second link for a day that already has one", async () => {
    const { call } = await connect(db, adapter);
    const a = addRestaurant(db, "Thai Basil");
    const b = addRestaurant(db, "Sushi Ren");
    const args = (id: string) => ({
      target_date: FUTURE_MONDAY,
      restaurant_id_or_name: id,
      group_order_url: "https://www.doordash.com/group-order/x",
      budget_cents: 2000,
    });
    expect((await call("lunchbell_record_link", args(a))).isError).toBeFalsy();
    const dup = await call("lunchbell_record_link", args(b));
    expect(dup.isError).toBe(true);
    expect(dup.content[0].text).toMatch(/lunchbell_cancel_link/);
  });

  it("returns a replacement when a store can't be provisioned", async () => {
    const { call } = await connect(db, adapter);
    addRestaurant(db, "Thai Basil");
    addRestaurant(db, "Sushi Ren");

    const res = await call("lunchbell_report_provisioning_issue", {
      target_date: FUTURE_MONDAY,
      restaurant_id_or_name: "Thai Basil",
      issue: "store_closed",
      details: "closed for renovation",
    });
    expect(res.isError).toBeFalsy();
    expect(res.structuredContent!.replacement.restaurant_name).toBe("Sushi Ren");
  });

  it("treats a logged-out session as an admin problem, not a restaurant one", async () => {
    const { call } = await connect(db, adapter);
    addRestaurant(db, "Thai Basil");
    const res = await call("lunchbell_report_provisioning_issue", {
      target_date: FUTURE_MONDAY,
      restaurant_id_or_name: "Thai Basil",
      issue: "logged_out",
    });
    expect(res.structuredContent!.replacement).toBeNull();
    expect(res.structuredContent!.guidance).toMatch(/log into/i);
  });

  it("validates settings before storing them", async () => {
    const { call } = await connect(db, adapter);

    const badPolicy = await call("lunchbell_set_setting", {
      key: "rotation_policy",
      value: "vibes",
    });
    expect(badPolicy.isError).toBe(true);

    const badTz = await call("lunchbell_set_setting", { key: "timezone", value: "Mars/Olympus" });
    expect(badTz.isError).toBe(true);
    expect(badTz.content[0].text).toMatch(/IANA/);

    // 9 is storable now (platform caps clamp the effective horizon at plan time)…
    const okHorizon = await call("lunchbell_set_setting", {
      key: "provisioning_horizon_days",
      value: "9",
    });
    expect(okHorizon.isError).toBeFalsy();
    // …but nonsense still isn't.
    const badHorizon = await call("lunchbell_set_setting", {
      key: "provisioning_horizon_days",
      value: "20",
    });
    expect(badHorizon.isError).toBe(true);
    expect(badHorizon.content[0].text).toMatch(/platform_caps/);

    const badSkip = await call("lunchbell_set_setting", {
      key: "skip_dates",
      value: '["not-a-date"]',
    });
    expect(badSkip.isError).toBe(true);

    const good = await call("lunchbell_set_setting", { key: "no_repeat_days", value: "5" });
    expect(good.isError).toBeFalsy();
  });

  it("rejects a meal config whose reminder would fire before the post", async () => {
    const { call } = await connect(db, adapter);
    const res = await call("lunchbell_set_meal_config", {
      meal: "lunch",
      post_time_local: "08:30",
      cutoff_time_local: "10:45",
      reminder_lead_minutes: 300,
    });
    expect(res.isError).toBe(true);
    expect(res.content[0].text).toMatch(/Shorten the lead/);
  });

  it("rejects a cutoff earlier than the post time", async () => {
    const { call } = await connect(db, adapter);
    const res = await call("lunchbell_set_meal_config", {
      meal: "lunch",
      post_time_local: "11:00",
      cutoff_time_local: "10:45",
    });
    expect(res.isError).toBe(true);
  });

  it("rejects invalid input at the schema layer", async () => {
    const { call } = await connect(db, adapter);

    // Zod validation failures surface as error *results* (isError), not as
    // transport-level rejections, so the client still gets a readable message.
    const badPlatform = await call("lunchbell_add_restaurant", {
      name: "Bad",
      platform: "grubhub", // not in the enum
      store_url: "https://example.com",
    });
    expect(badPlatform.isError).toBe(true);
    expect(badPlatform.content[0].text).toMatch(/doordash/);

    const badUrl = await call("lunchbell_add_restaurant", {
      name: "Bad",
      platform: "doordash",
      store_url: "not-a-url",
    });
    expect(badUrl.isError).toBe(true);

    // Neither invalid call should have written anything.
    const list = await call("lunchbell_list_restaurants", {});
    expect(list.structuredContent!.count).toBe(0);
  });

  it("surfaces a low-queue warning in status", async () => {
    const { call } = await connect(db, adapter);
    addRestaurant(db, "Thai Basil");
    const res = await call("lunchbell_get_status", {});
    const warnings = res.structuredContent!.warnings as string[];
    expect(warnings.some((w) => /Queue depth/.test(w))).toBe(true);
  });

  it("warns when the roster is too small for the no-repeat window", async () => {
    const { call } = await connect(db, adapter);
    addRestaurant(db, "Thai Basil");
    addRestaurant(db, "Sushi Ren");
    setSetting(db, "no_repeat_days", "7");
    const res = await call("lunchbell_get_rotation_stats", {});
    const obs = res.structuredContent!.observations as string[];
    expect(obs.some((o) => /can't always be honored/.test(o))).toBe(true);
  });

  it("blocks a reroll on a day that already has a created order", async () => {
    const { call } = await connect(db, adapter);
    const r = addRestaurant(db, "Thai Basil");
    addRestaurant(db, "Sushi Ren");
    await call("lunchbell_record_link", {
      target_date: FUTURE_MONDAY,
      restaurant_id_or_name: r,
      group_order_url: "https://www.doordash.com/group-order/x",
      budget_cents: 2000,
    });
    const res = await call("lunchbell_reroll_pick", { target_date: FUTURE_MONDAY });
    expect(res.isError).toBe(true);
    expect(res.content[0].text).toMatch(/lunchbell_cancel_link/);
  });

  it("cancels a queued link and frees the day", async () => {
    const { call } = await connect(db, adapter);
    const r = addRestaurant(db, "Thai Basil");
    const rec = await call("lunchbell_record_link", {
      target_date: FUTURE_MONDAY,
      restaurant_id_or_name: r,
      group_order_url: "https://www.doordash.com/group-order/x",
      budget_cents: 2000,
    });
    const linkId = rec.structuredContent!.link.id;

    const cancelled = await call("lunchbell_cancel_link", { link_id: linkId, reason: "closed" });
    expect(cancelled.isError).toBeFalsy();
    // The reminder must make clear Lunch Bell can't cancel the platform-side order.
    expect(cancelled.structuredContent!.reminder).toMatch(/still exists on the platform/i);

    const daily = await call("lunchbell_get_daily_post", { date: FUTURE_MONDAY });
    expect(daily.structuredContent!.action).toBe("alert_admin");
  });

  it("refuses to post when the adapter is unconfigured", async () => {
    const unconfigured = new NoopAdapter();
    unconfigured.isConfigured = () => false;
    const { call } = await connect(db, unconfigured);
    const r = addRestaurant(db, "Thai Basil");
    await call("lunchbell_record_link", {
      target_date: TUE,
      restaurant_id_or_name: r,
      group_order_url: "https://www.doordash.com/group-order/x",
      budget_cents: 2000,
    });
    const res = await call("lunchbell_post_to_slack", { date: TUE });
    expect(res.isError).toBe(true);
    expect(res.content[0].text).toMatch(/SLACK_BOT_TOKEN/);
  });

  it("rejects a duplicate restaurant name with a pointer to the update tool", async () => {
    const { call } = await connect(db, adapter);
    const args = {
      name: "Thai Basil",
      platform: "doordash",
      store_url: "https://www.doordash.com/store/thai",
    };
    expect((await call("lunchbell_add_restaurant", args)).isError).toBeFalsy();
    const dup = await call("lunchbell_add_restaurant", args);
    expect(dup.isError).toBe(true);
    expect(dup.content[0].text).toMatch(/lunchbell_update_restaurant/);
  });

  describe("platform caps", () => {
    it("clamps the planning horizon to the tightest platform on the roster", async () => {
      const { call } = await connect(db, adapter);
      addRestaurant(db, "Thai Basil", { platform: "doordash" });
      addRestaurant(db, "Sushi Ren", { platform: "ubereats" });

      // Phase 0 discovers Uber Eats only schedules 2 days ahead.
      const set = await call("lunchbell_set_platform_caps", {
        platform: "ubereats",
        max_preorder_days: 2,
        verified: true,
      });
      expect(set.isError).toBeFalsy();
      expect(set.structuredContent!.effective_horizon_days).toBe(2);

      const plan = await call("lunchbell_get_provisioning_plan", {});
      const dates = [
        ...(plan.structuredContent!.entries as any[]).map((e) => e.target_date),
        ...(plan.structuredContent!.already_covered as any[]).map((e) => e.target_date),
        ...(plan.structuredContent!.unfillable as any[]).map((e) => e.target_date),
      ];
      expect(dates.length).toBe(2); // not 4

      // Deactivating the ubereats restaurant releases the clamp.
      await call("lunchbell_update_restaurant", { id_or_name: "Sushi Ren", active: false });
      const status = await call("lunchbell_get_status", {});
      expect(status.structuredContent!.config.provisioning_horizon_days).toBe(4);
    });

    it("warns when an in-use platform is unverified, and stops after verification", async () => {
      const { call } = await connect(db, adapter);
      addRestaurant(db, "Sushi Ren", { platform: "ubereats" });

      const before = await call("lunchbell_get_status", {});
      const w1 = before.structuredContent!.warnings as string[];
      expect(w1.some((w) => /ubereats.*UNVERIFIED/i.test(w))).toBe(true);

      await call("lunchbell_set_platform_caps", { platform: "ubereats", verified: true });
      const after = await call("lunchbell_get_status", {});
      const w2 = after.structuredContent!.warnings as string[];
      expect(w2.some((w) => /ubereats.*UNVERIFIED/i.test(w))).toBe(false);
    });

    it("does not warn about platforms nobody uses", async () => {
      const { call } = await connect(db, adapter);
      addRestaurant(db, "Thai Basil", { platform: "doordash" });
      const res = await call("lunchbell_get_status", {});
      const warnings = res.structuredContent!.warnings as string[];
      expect(warnings.some((w) => /ubereats/i.test(w))).toBe(false);
    });

    it("downgrades the budget-mismatch error to a note when the platform allows edits", async () => {
      const { call } = await connect(db, adapter);
      const r = addRestaurant(db, "Sushi Ren", { platform: "ubereats" });
      await call("lunchbell_set_platform_caps", {
        platform: "ubereats",
        budget_mutable: true,
        verified: true,
      });

      const res = await call("lunchbell_record_link", {
        target_date: FUTURE_MONDAY,
        restaurant_id_or_name: r,
        group_order_url: "https://www.ubereats.com/group/xyz",
        budget_cents: 2200, // ≠ planned 2000, no confirm flag
      });
      expect(res.isError).toBeFalsy();
      expect(res.structuredContent!.note).toMatch(/allows editing/i);
    });

    it("exposes caps in the status dashboard", async () => {
      const { call } = await connect(db, adapter);
      const res = await call("lunchbell_get_status", {});
      const caps = res.structuredContent!.config.platform_caps as any[];
      expect(caps.map((c) => c.platform).sort()).toEqual(["doordash", "ubereats"]);
      expect(caps.find((c) => c.platform === "doordash").verified).toBe(true);
      expect(caps.find((c) => c.platform === "ubereats").verified).toBe(false);
    });
  });

  it("uses a restaurant's budget override in the provisioning plan", async () => {
    const { call } = await connect(db, adapter);
    addRestaurant(db, "Fancy Place", { budgetOverride: 3500 });
    const plan = await call("lunchbell_get_provisioning_plan", { days: 1 });
    const entry = (plan.structuredContent!.entries as any[])[0];
    expect(entry.restaurant_name).toBe("Fancy Place");
    expect(entry.budget_cents).toBe(3500);
    expect(entry.budget_display).toBe("$35");
  });
});
