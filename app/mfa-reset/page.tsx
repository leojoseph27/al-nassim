"use client";

import { useState, useEffect, Suspense } from "react";
import { useRouter, useSearchParams } from "next/navigation";

/**
 * Public staff MFA reset page. Reached via a single-use administrator-issued
 * link (/mfa-reset?token=...). Requires the staff member's existing password,
 * then verifies the new WhatsApp number by OTP before saving it. No session
 * is created — afterwards the staff member signs in normally with password
 * + WhatsApp code.
 */
function MfaResetForm() {
  const router = useRouter();
  const searchParams = useSearchParams();
  const token = (searchParams.get("token") || "").trim();

  const [password, setPassword] = useState("");
  const [phone, setPhone] = useState("");
  const [code, setCode] = useState("");
  const [stage, setStage] = useState<"creds" | "otp" | "done">("creds");
  const [phoneMasked, setPhoneMasked] = useState("");
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(false);

  useEffect(() => {
    if (!token) setError("This link is incomplete. Ask an administrator for a new reset link.");
  }, [token]);

  async function submitCreds(e: React.FormEvent) {
    e.preventDefault();
    if (loading) return;
    setError("");
    setLoading(true);
    try {
      const res = await fetch("/api/auth/mfa/reset/verify", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        credentials: "same-origin",
        body: JSON.stringify({ token, password, phone }),
      });
      const data = await res.json();
      if (data.success && data.data?.mfaRequired) {
        setPhoneMasked(data.data.phoneMasked || "");
        setStage("otp");
      } else {
        setError(data.error || "Reset failed.");
      }
    } catch {
      setError("Network error. Please try again.");
    } finally {
      setLoading(false);
    }
  }

  async function submitCode(e: React.FormEvent) {
    e.preventDefault();
    if (loading) return;
    setError("");
    setLoading(true);
    try {
      const res = await fetch("/api/auth/mfa/reset/complete", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        credentials: "same-origin",
        body: JSON.stringify({ code }),
      });
      const data = await res.json();
      if (data.success) {
        setStage("done");
      } else {
        setError(data.error || "Verification failed.");
      }
    } catch {
      setError("Network error. Please try again.");
    } finally {
      setLoading(false);
    }
  }

  return (
    <div className="min-h-screen bg-gray-50 flex items-center justify-center px-4">
      <div className="w-full max-w-md">
        <div className="text-center mb-8">
          <span className="font-bold text-2xl text-gray-900 tracking-wide">AL-NASSIM</span>
          <p className="text-gray-500 text-sm mt-1">WhatsApp Number Reset</p>
        </div>
        <div className="bg-white rounded-2xl shadow-xl p-8 border border-gray-200">
          {error && (
            <div className="mb-5 bg-red-50 border border-red-200 rounded-lg p-3 text-red-700 text-sm">{error}</div>
          )}

          {stage === "creds" && (
            <form onSubmit={submitCreds} className="space-y-5">
              <p className="text-gray-500 text-sm">
                Enter your current password and the NEW WhatsApp number to register. A verification code will be
                sent to that number.
              </p>
              <div>
                <label className="block text-xs font-semibold text-gray-500 uppercase tracking-wide mb-1.5">Current password</label>
                <input
                  type="password"
                  value={password}
                  onChange={(e) => setPassword(e.target.value)}
                  required
                  autoComplete="current-password"
                  className="w-full bg-white border border-gray-300 text-gray-900 text-sm px-4 py-3 rounded-lg placeholder:text-gray-400 focus:outline-none focus:ring-2 focus:ring-blue-500"
                  placeholder="••••••••"
                />
              </div>
              <div>
                <label className="block text-xs font-semibold text-gray-500 uppercase tracking-wide mb-1.5">New WhatsApp number</label>
                <input
                  type="tel"
                  value={phone}
                  onChange={(e) => setPhone(e.target.value)}
                  required
                  className="w-full bg-white border border-gray-300 text-gray-900 text-sm px-4 py-3 rounded-lg placeholder:text-gray-400 focus:outline-none focus:ring-2 focus:ring-blue-500"
                  placeholder="+965 …"
                />
              </div>
              <button
                type="submit"
                disabled={loading || !token}
                className={`w-full py-3.5 rounded-lg text-sm font-bold tracking-wide transition-all ${loading || !token ? "bg-gray-200 text-gray-500 cursor-not-allowed" : "bg-blue-600 text-white hover:bg-blue-700"}`}
              >
                {loading ? "Sending…" : "Send verification code"}
              </button>
            </form>
          )}

          {stage === "otp" && (
            <form onSubmit={submitCode} className="space-y-5">
              <p className="text-gray-500 text-sm">
                Enter the 6-digit code sent to <span className="text-gray-800 font-semibold">{phoneMasked}</span>.
              </p>
              <div>
                <label className="block text-xs font-semibold text-gray-500 uppercase tracking-wide mb-1.5">Verification code</label>
                <input
                  type="text"
                  inputMode="numeric"
                  pattern="\d{6}"
                  maxLength={6}
                  value={code}
                  onChange={(e) => setCode(e.target.value.replace(/\D/g, "").slice(0, 6))}
                  required
                  autoComplete="one-time-code"
                  className="w-full bg-white border border-gray-300 text-gray-900 text-2xl tracking-[0.5em] text-center px-4 py-3 rounded-lg font-mono placeholder:text-gray-400 focus:outline-none focus:ring-2 focus:ring-blue-500"
                  placeholder="••••••"
                />
              </div>
              <button
                type="submit"
                disabled={loading || code.length !== 6}
                className={`w-full py-3.5 rounded-lg text-sm font-bold tracking-wide transition-all ${loading || code.length !== 6 ? "bg-gray-200 text-gray-500 cursor-not-allowed" : "bg-blue-600 text-white hover:bg-blue-700"}`}
              >
                {loading ? "Verifying…" : "Verify and save number"}
              </button>
            </form>
          )}

          {stage === "done" && (
            <div className="space-y-5 text-center">
              <p className="text-green-400 text-sm font-semibold">Your new WhatsApp number is registered.</p>
              <p className="text-gray-500 text-sm">Sign in with your password — the verification code will now arrive on the new number.</p>
              <button
                type="button"
                onClick={() => router.push("/admin/login")}
                className="w-full py-3.5 rounded-lg text-sm font-bold bg-blue-600 text-white hover:bg-blue-700"
              >
                Go to sign in
              </button>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}

export default function MfaResetPage() {
  return (
    <Suspense fallback={<div className="min-h-screen bg-gray-50 flex items-center justify-center text-gray-500">Loading…</div>}>
      <MfaResetForm />
    </Suspense>
  );
}
