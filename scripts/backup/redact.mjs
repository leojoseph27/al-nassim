// AL-NASSIM shared credential redaction for logs and diagnostics.
//
// Removes database credentials (and other obvious secrets) from arbitrary
// diagnostic text BEFORE it is written anywhere, while preserving useful
// non-sensitive context (hosts, ports, database names, commands, sizes).
//
// Covers:
//   - URL connection strings: postgres://user:pass@host/db (password masked,
//     URL-encoded passwords handled via the URL parser where possible)
//   - user[:password]@host tokens in arbitrary text
//   - PostgreSQL keyword/value strings: password=... / password = ... (also
//     quoted values, single or double)
//   - PGPASSWORD=... and password: ... JSON-ish forms
//   - nested/multi-line text (applied line-by-line and to whole strings)
//
// This module contains no secrets itself and never logs.

const MASK = "***";

function maskUrlCredentials(text) {
  // 1) well-formed URLs with a scheme: parse and rebuild with masked password
  text = text.replace(
    /\b[a-zA-Z][a-zA-Z0-9+.-]*:\/\/[^\s"'<>]+/g,
    (match) => {
      try {
        const u = new URL(match);
        if (!u.password && !u.username) return match;
        if (u.password) u.password = MASK;
        else if (u.username) u.username = MASK;
        return u.toString();
      } catch {
        // not parseable — fall through to pattern-based masking below
        return match.replace(/(\/\/[^/:@/\s]+:)([^@/\s]+)/, (_m, p1) => p1 + MASK);
      }
    },
  );
  // 2) bare user:pass@host tokens (no scheme) e.g. inside "host=... user=... " text
  text = text.replace(/(\b[\w.%-]+:)([^@\s/]+)(@[\w.-]+)/g, (_m, p1, _p2, p3) => p1 + MASK + p3);
  return text;
}

function maskKeywordValue(text) {
  // keyword/value connection strings and env style: password = 'x' / password=x
  text = text.replace(
    /(\bpassword\s*[=:]\s*)("[^"]*"|'[^']*'|[^\s;,&]+)/gi,
    (_m, p1) => p1 + MASK,
  );
  // PGPASSWORD env assignments
  text = text.replace(/(\bPGPASSWORD\s*[=:]\s*)("[^"]*"|'[^']*'|[^\s&|;]+)/gi, (_m, p1) => p1 + MASK);
  // JSON-ish "password": "x"
  text = text.replace(/("(?:password|pwd|pass)"\s*:\s*)("[^"]*"|'[^']*'|[^,\s}]+)/gi, (_m, p1) => p1 + MASK);
  return text;
}

export function redactSecrets(input) {
  if (input === null || input === undefined) return input;
  let text = typeof input === "string" ? input : String(input);
  const before = text;
  text = maskUrlCredentials(text);
  text = maskKeywordValue(text);
  // nested error strings are plain text — both passes above already apply
  // recursively because they operate on the flattened string.
  return text !== before || typeof input === "string" ? text : input;
}

// Convenience: build a Node child-process "safe message" from an execFile error.
// Node formats these as `Command failed: <cmd> <args joined>` — args may contain
// connection strings. We keep the command name and the sanitized remainder.
export function redactError(err) {
  if (!err) return "";
  const parts = [];
  if (err.message) parts.push(String(err.message));
  if (err.stderr) parts.push(String(err.stderr));
  if (err.stdout) parts.push(String(err.stdout));
  return redactSecrets(parts.join(" | ").split("\n")[0].trim());
}
