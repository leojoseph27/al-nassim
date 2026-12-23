/**
 * lib/validation.ts — Zod v4 user-facing validation messages.
 *
 * Maps ZodError issues to short, field-specific, non-technical English
 * messages. Safety rules:
 *   - Only issue metadata (code, path, expected/received TYPE, limits) is
 *     used — never the submitted value, so user input can never be echoed.
 *   - No stack traces, schema paths, or DB details.
 *   - Returns null when no friendly message can be derived; callers fall
 *     back to their existing generic text.
 */
import type { ZodError } from "zod";

function cap(s: string): string {
  return s.charAt(0).toUpperCase() + s.slice(1);
}

function prettyField(path: PropertyKey[]): string {
  if (!path.length) return "";
  return String(path[path.length - 1])
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replace(/[_-]/g, " ")
    .toLowerCase();
}

export function friendlyZodMessage(error: ZodError): string | null {
  const issue = error.issues[0];
  if (!issue) return null;
  const f = prettyField(issue.path);
  const field = f ? cap(f) : "Value";
  const meta = issue as unknown as Record<string, unknown>;
  switch (issue.code) {
    case "invalid_type": {
      const received = String(meta.received ?? "");
      if (received === "undefined" || received.includes("missing") || received === "(none)" || received === "") {
        return `${field} is required.`;
      }
      return `${field} must be ${meta.expected === "number" ? "a number" : meta.expected === "boolean" ? "true or false" : "text"}.`;
    }
    case "too_small": {
      const min = meta.minimum;
      const origin = String(meta.origin ?? "");
      const unit = origin === "string" ? " characters" : "";
      return `${field} is too small${min != null ? ` (minimum ${String(min)}${unit})` : ""}.`;
    }
    case "too_big": {
      const max = meta.maximum;
      const origin = String(meta.origin ?? "");
      const unit = origin === "string" ? " characters" : "";
      return `${field} is too large${max != null ? ` (maximum ${String(max)}${unit})` : ""}.`;
    }
    case "invalid_format": {
      const fmt = String(meta.format ?? "");
      if (fmt === "email") return `${field} must be a valid email address.`;
      if (fmt === "uuid") return `${field} must be a valid identifier.`;
      return `${field} has an invalid format.`;
    }
    case "invalid_value": {
      const vals = meta.values;
      return `${field} must be one of the allowed options${Array.isArray(vals) && vals.length ? ` (${vals.join(", ")})` : ""}.`;
    }
    case "unrecognized_keys":
      return "The request contains unexpected fields.";
    default:
      return issue.message || null;
  }
}

/** Friendly message or the caller's fallback when none can be derived. */
export function zodMessageOr(error: ZodError, fallback: string): string {
  return friendlyZodMessage(error) ?? fallback;
}
