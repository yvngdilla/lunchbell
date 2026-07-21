import { z } from "zod";
import type { MessageAdapter } from "../adapters.js";
import type { DB, Meal } from "../db.js";

export interface ToolContext {
  db: DB;
  adapter: MessageAdapter;
  /** Recorded in the audit trail on write tools. */
  actor: string;
}

export const MealSchema = z
  .enum(["breakfast", "lunch", "dinner"])
  .default("lunch")
  .describe("Which meal. v1 only enables lunch.");

export const IsoDateSchema = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/, "Use YYYY-MM-DD.")
  .describe("Calendar date in the configured timezone, YYYY-MM-DD.");

export const PlatformSchema = z
  .enum(["doordash", "ubereats"])
  .describe("Delivery platform hosting the store.");

export interface ToolResult {
  // The SDK's CallToolResult carries an open index signature; matching it here
  // keeps handlers assignable without casting at every registration site.
  [x: string]: unknown;
  content: { type: "text"; text: string }[];
  structuredContent?: Record<string, unknown>;
  isError?: boolean;
}

/** Success: a human-readable summary plus the structured payload. */
export function ok(summary: string, structured: Record<string, unknown>): ToolResult {
  return {
    content: [{ type: "text", text: summary }],
    structuredContent: structured,
  };
}

/**
 * Failure. Every message should name the fix, not just the problem — an agent
 * reading this is deciding what to call next.
 */
export function fail(message: string, structured: Record<string, unknown> = {}): ToolResult {
  return {
    content: [{ type: "text", text: `Error: ${message}` }],
    structuredContent: { ok: false, error: message, ...structured },
    isError: true,
  };
}

/** Wrap a handler so an unexpected throw becomes a readable tool error. */
export function guard<T extends unknown[]>(
  fn: (...args: T) => ToolResult | Promise<ToolResult>,
): (...args: T) => Promise<ToolResult> {
  return async (...args: T) => {
    try {
      return await fn(...args);
    } catch (err) {
      return fail(err instanceof Error ? err.message : String(err));
    }
  };
}

export function requireMeal(m: string | undefined): Meal {
  return (m ?? "lunch") as Meal;
}

/** Common envelope fields so every structured response is self-describing. */
export const OkShape = { ok: z.boolean() };
