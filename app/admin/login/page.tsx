"use client";

import { useState, useEffect, Suspense } from "react";
import { useRouter, useSearchParams } from "next/navigation";

// Dedicated Store Orders Staff account (see scripts/create-store-orders-staff.mjs).
// After sign-in this account — and every STAFF-role account — goes straight to
// the printed order document view (/internal-orders2.html) instead of the admin
// dashboard. Identity is matched by email for the dedicated account; the
// account's role, and every other staff/admin account, behave exactly as
// before. Admins keep their existing destination.
const STORE_ORDERS_STAFF_EMAIL = "store.orders@alnassim.com";
// The successful STAFF login destination (staff only — admins are unaffected).
const STAFF_LOGIN_DESTINATION = "/internal-orders2.html";
// The legacy staff orders page stays reachable directly at /internal-orders(.html).

// O-theme: light mode for all internal/admin interfaces (the customer
// storefront keeps its own dark theme).

function AdminLoginForm() {
  const router = useRouter();
  const searchParams = useSearchParams();
  const rawRedirect = searchParams.get("redirect") || "/admin";
  const normalizedRedirect = rawRedirect.replace(/\.html$/, "");
  const redirect = normalizedRedirect.startsWith("/admin") || normalizedRedirect.startsWith("/internal-orders")
    ? normalizedRedirect
    : "/admin";
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(false);
  const [remember, setRemember] = useState(true);
  const [showPassword, setShowPassword] = useState(false);

  // --- WhatsApp OTP second factor (staff/admin only) ---
  const [mfa, setMfa] = useState<{ phoneMasked: string } | null>(null);
  const [otp, setOtp] = useState("");
  const [backupCode, setBackupCode] = useState("");
  const [useBackup, setUseBackup] = useState(false);
  const [mfaError, setMfaError] = useState("");
  const [mfaLoading, setMfaLoading] = useState(false);
  const [resendIn, setResendIn] = useState(0);
  const [newCodes, setNewCodes] = useState<string[] | null>(null);
  const [newCodesCopied, setNewCodesCopied] = useState(false);

  useEffect(() => {
    if (resendIn <= 0) return;
    const t = setTimeout(() => setResendIn((s) => s - 1), 1000);
    return () => clearTimeout(t);
  }, [resendIn]);

  // Check if already logged in
  useEffect(() => {
    fetch("/api/auth/me", { credentials: "same-origin" })
      .then((r) => r.json())
      .then((data) => {
        if (data?.data?.user && (data.data.user.role === "ADMIN" || data.data.user.role === "STAFF")) {
          router.push(data.data.user.role === "STAFF" || data.data.user.email === STORE_ORDERS_STAFF_EMAIL ? STAFF_LOGIN_DESTINATION : redirect);
        }
      })
      .catch(() => {});
  }, [router, redirect]);

  function destinationFor(role: string, userEmail: string) {
    return role === "STAFF" || userEmail === STORE_ORDERS_STAFF_EMAIL ? STAFF_LOGIN_DESTINATION : redirect;
  }

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    if (loading) return;
    setError("");
    setLoading(true);
    try {
      const res = await fetch("/api/auth/login", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        credentials: "same-origin",
        body: JSON.stringify({ email, password }),
      });
      const data = await res.json();
      if (data.success && data.data?.user) {
        const role = data.data.user.role;
        if (role === "ADMIN" || role === "STAFF") {
          router.push(destinationFor(role, data.data.user.email));
        } else {
          setError("This account does not have staff access.");
        }
      } else if (data.success && data.data?.mfaRequired) {
        // Password accepted — WhatsApp OTP sent to the registered number.
        setMfa({ phoneMasked: data.data.phoneMasked });
        setResendIn(60);
        setOtp("");
        setMfaError("");
      } else {
        setError(data.error || "Invalid email or password.");
      }
    } catch {
      setError("Network error. Please try again.");
    } finally {
      setLoading(false);
    }
  }

  function finishLogin(data: any) {
    if (data?.backupCodes?.length) {
      setNewCodes(data.backupCodes);
      setNewCodesCopied(false);
      return;
    }
    router.push(destinationFor(data.user.role, data.user.email));
  }

  async function handleVerify(e: React.FormEvent) {
    e.preventDefault();
    if (mfaLoading) return;
    setMfaError("");
    setMfaLoading(true);
    try {
      const res = await fetch("/api/auth/mfa/verify", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        credentials: "same-origin",
        body: JSON.stringify({ code: otp }),
      });
      const data = await res.json();
      if (data.success && data.data?.user) {
        finishLogin(data.data);
        return;
      }
      if (res.status === 401) {
        setMfa(null);
        setError(data.error || "Verification session expired. Please sign in again.");
        return;
      }
      setMfaError(data.error || "Verification failed.");
    } catch {
      setMfaError("Network error. Please try again.");
    } finally {
      setMfaLoading(false);
    }
  }

  async function handleResend() {
    if (mfaLoading || resendIn > 0) return;
    setMfaError("");
    setMfaLoading(true);
    try {
      const res = await fetch("/api/auth/mfa/resend", {
        method: "POST",
        credentials: "same-origin",
      });
      const data = await res.json();
      if (data.success) {
        setResendIn(60);
        if (data.data?.phoneMasked) setMfa({ phoneMasked: data.data.phoneMasked });
      } else if (res.status === 401) {
        setMfa(null);
        setError(data.error || "Verification session expired. Please sign in again.");
      } else {
        setMfaError(data.error || "Could not resend the code.");
        if (typeof data.error === "string" && /wait \d+s/.test(data.error)) {
          setResendIn(60);
        }
      }
    } catch {
      setMfaError("Network error. Please try again.");
    } finally {
      setMfaLoading(false);
    }
  }

  async function handleBackupLogin(e: React.FormEvent) {
    e.preventDefault();
    if (mfaLoading) return;
    setMfaError("");
    setMfaLoading(true);
    try {
      const res = await fetch("/api/auth/mfa/backup", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        credentials: "same-origin",
        body: JSON.stringify({ code: backupCode }),
      });
      const data = await res.json();
      if (data.success && data.data?.user) {
        finishLogin(data.data);
        return;
      }
      if (res.status === 401) {
        setMfa(null);
        setError(data.error || "Verification session expired. Please sign in again.");
        return;
      }
      setMfaError(data.error || "Invalid backup code.");
    } catch {
      setMfaError("Network error. Please try again.");
    } finally {
      setMfaLoading(false);
    }
  }

  const inputCls =
    "w-full bg-white border border-gray-300 text-gray-900 text-sm px-4 py-3 rounded-lg focus:outline-none focus:ring-2 focus:ring-blue-500 focus:border-transparent placeholder:text-gray-400";

  /* ---------------- Views ---------------- */

  if (newCodes) {
    return (
      <div className="min-h-screen bg-gray-50 flex items-center justify-center px-4">
        <div className="w-full max-w-md">
          <div className="bg-white rounded-2xl shadow-xl p-8 border border-gray-200">
            <h1 className="text-lg font-bold text-gray-900 mb-2">Save your backup codes</h1>
            <p className="text-gray-500 text-sm mb-4">
              These one-time codes are the only way to sign in if you lose access to your WhatsApp number.
              They are shown <span className="text-amber-600 font-semibold">only this once</span> and are stored
              hashed on the server. Store them somewhere safe offline.
            </p>
            <div className="bg-gray-50 border border-gray-200 rounded-lg p-4 font-mono text-sm text-gray-800 grid grid-cols-2 gap-2 mb-4">
              {newCodes.map((c) => (
                <span key={c}>{c}</span>
              ))}
            </div>
            <div className="flex gap-2">
              <button
                type="button"
                onClick={() => {
                  navigator.clipboard?.writeText(newCodes.join("\n"));
                  setNewCodesCopied(true);
                }}
                className="flex-1 py-2.5 rounded-lg text-sm font-semibold bg-gray-100 text-gray-700 hover:bg-gray-200 border border-gray-200"
              >
                {newCodesCopied ? "Copied ✓" : "Copy codes"}
              </button>
              <button
                type="button"
                onClick={() => {
                  router.push("/admin");
                }}
                className="flex-1 py-2.5 rounded-lg text-sm font-bold bg-blue-600 text-white hover:bg-blue-700"
              >
                I&apos;ve saved them — continue
              </button>
            </div>
          </div>
        </div>
      </div>
    );
  }

  if (mfa) {
    return (
      <div className="min-h-screen bg-gray-50 flex items-center justify-center px-4">
        <div className="w-full max-w-md">
          <div className="text-center mb-8">
            <div className="inline-flex items-center gap-2 mb-2">
              <span className="font-bold text-2xl text-gray-900 tracking-wide">AL-NASSIM</span>
            </div>
            <p className="text-gray-500 text-sm">Two-step verification</p>
          </div>
          <div className="bg-white rounded-2xl shadow-xl p-8 border border-gray-200">
            {useBackup ? (
              <form onSubmit={handleBackupLogin} className="space-y-5">
                {mfaError && (
                  <div className="bg-red-50 border border-red-200 rounded-lg p-3 text-red-700 text-sm">{mfaError}</div>
                )}
                <p className="text-gray-500 text-sm">
                  Enter one of your one-time backup codes (administrators only).
                </p>
                <div>
                  <label className="block text-xs font-semibold text-gray-500 uppercase tracking-wide mb-1.5">Backup code</label>
                  <input
                    type="text"
                    value={backupCode}
                    onChange={(e) => setBackupCode(e.target.value)}
                    required
                    autoComplete="off"
                    spellCheck={false}
                    className="w-full bg-white border border-gray-300 text-gray-900 text-sm px-4 py-3 rounded-lg font-mono focus:outline-none focus:ring-2 focus:ring-blue-500 placeholder:text-gray-400"
                    placeholder="XXXX-XXXX-XXXX-XXXX"
                  />
                </div>
                <button
                  type="submit"
                  disabled={mfaLoading}
                  className={`w-full py-3.5 rounded-lg text-sm font-bold tracking-wide transition-all ${mfaLoading ? "bg-gray-200 text-gray-500 cursor-not-allowed" : "bg-blue-600 text-white hover:bg-blue-700"}`}
                >
                  {mfaLoading ? "Verifying…" : "Verify backup code"}
                </button>
                <div className="text-center">
                  <button
                    type="button"
                    onClick={() => { setUseBackup(false); setMfaError(""); }}
                    className="text-xs text-gray-500 hover:text-gray-700"
                  >
                    ← Use a WhatsApp code instead
                  </button>
                </div>
              </form>
            ) : (
              <form onSubmit={handleVerify} className="space-y-5">
                {mfaError && (
                  <div className="bg-red-50 border border-red-200 rounded-lg p-3 text-red-700 text-sm">{mfaError}</div>
                )}
                <p className="text-gray-500 text-sm">
                  We sent a 6-digit verification code to your registered WhatsApp number{" "}
                  <span className="text-gray-800 font-semibold">{mfa.phoneMasked}</span>. It expires in 5 minutes.
                </p>
                <div>
                  <label className="block text-xs font-semibold text-gray-500 uppercase tracking-wide mb-1.5">Verification code</label>
                  <input
                    type="text"
                    inputMode="numeric"
                    pattern="\d{6}"
                    maxLength={6}
                    value={otp}
                    onChange={(e) => setOtp(e.target.value.replace(/\D/g, "").slice(0, 6))}
                    required
                    autoComplete="one-time-code"
                    className="w-full bg-white border border-gray-300 text-gray-900 text-2xl tracking-[0.5em] text-center px-4 py-3 rounded-lg font-mono focus:outline-none focus:ring-2 focus:ring-blue-500 placeholder:text-gray-400"
                    placeholder="••••••"
                  />
                </div>
                <button
                  type="submit"
                  disabled={mfaLoading || otp.length !== 6}
                  className={`w-full py-3.5 rounded-lg text-sm font-bold tracking-wide transition-all ${mfaLoading || otp.length !== 6 ? "bg-gray-200 text-gray-500 cursor-not-allowed" : "bg-blue-600 text-white hover:bg-blue-700"}`}
                >
                  {mfaLoading ? "Verifying…" : "Verify"}
                </button>
                <div className="flex items-center justify-between text-xs">
                  <button
                    type="button"
                    onClick={handleResend}
                    disabled={resendIn > 0 || mfaLoading}
                    className={resendIn > 0 ? "text-gray-400 cursor-not-allowed" : "text-blue-600 hover:text-blue-700"}
                  >
                    {resendIn > 0 ? `Resend code in ${resendIn}s` : "Resend code"}
                  </button>
                  <button
                    type="button"
                    onClick={() => { setUseBackup(true); setMfaError(""); }}
                    className="text-gray-500 hover:text-gray-700"
                  >
                    Use backup code
                  </button>
                </div>
                <div className="text-center">
                  <button
                    type="button"
                    onClick={() => { setMfa(null); setOtp(""); setMfaError(""); }}
                    className="text-xs text-gray-500 hover:text-gray-700"
                  >
                    ← Back to sign in
                  </button>
                </div>
              </form>
            )}
          </div>
        </div>
      </div>
    );
  }

  return (
    <div className="min-h-screen bg-gray-50 flex items-center justify-center px-4">
      <div className="w-full max-w-md">
        <div className="text-center mb-8">
          <div className="inline-flex items-center gap-2 mb-2">
            <span className="font-bold text-2xl text-gray-900 tracking-wide">AL-NASSIM</span>
          </div>
          <p className="text-gray-500 text-sm">Admin Panel Sign In</p>
        </div>
        <div className="bg-white rounded-2xl shadow-xl p-8 border border-gray-200">
          <form onSubmit={handleSubmit} className="space-y-5">
            {error && (
              <div className="bg-red-50 border border-red-200 rounded-lg p-3 text-red-700 text-sm">
                {error}
              </div>
            )}
            <div>
              <label className="block text-xs font-semibold text-gray-500 uppercase tracking-wide mb-1.5">Email</label>
              <input
                type="email"
                value={email}
                onChange={(e) => setEmail(e.target.value)}
                required
                autoComplete="email"
                className={inputCls}
                placeholder="admin@alnassim.com"
              />
            </div>
            <div>
              <label className="block text-xs font-semibold text-gray-500 uppercase tracking-wide mb-1.5">Password</label>
              <div className="relative">
                <input
                  type={showPassword ? "text" : "password"}
                  value={password}
                  onChange={(e) => setPassword(e.target.value)}
                  required
                  autoComplete="current-password"
                  className="w-full bg-white border border-gray-300 text-gray-900 text-sm px-4 py-3 pr-12 rounded-lg focus:outline-none focus:ring-2 focus:ring-blue-500 focus:border-transparent placeholder:text-gray-400"
                  placeholder="••••••••"
                />
                <button
                  type="button"
                  onClick={() => setShowPassword(!showPassword)}
                  className="absolute right-3 top-1/2 -translate-y-1/2 text-gray-400 hover:text-gray-600"
                >
                  {showPassword ? "🙈" : "👁"}
                </button>
              </div>
            </div>
            <div className="flex items-center justify-between">
              <label className="flex items-center gap-2 cursor-pointer">
                <input type="checkbox" checked={remember} onChange={(e) => setRemember(e.target.checked)} className="w-4 h-4 rounded accent-blue-600" />
                <span className="text-xs text-gray-500">Remember me</span>
              </label>
              <a href="/admin/forgot-password" className="text-xs text-gray-500 hover:text-gray-700">Forgot password?</a>
            </div>
            <button
              type="submit"
              disabled={loading}
              className={`w-full py-3.5 rounded-lg text-sm font-bold tracking-wide transition-all ${loading ? "bg-gray-200 text-gray-500 cursor-not-allowed" : "bg-blue-600 text-white hover:bg-blue-700"}`}
            >
              {loading ? "Signing in…" : "Sign In"}
            </button>
          </form>
          <div className="mt-6 pt-6 border-t border-gray-100 text-center">
            <a href="/home5.html" className="text-xs text-gray-500 hover:text-gray-700 transition-colors">← Back to Storefront</a>
          </div>
        </div>
      </div>
    </div>
  );
}

export default function AdminLoginPage() {
  return (
    <Suspense fallback={<div className="min-h-screen bg-gray-50 flex items-center justify-center text-gray-500">Loading…</div>}>
      <AdminLoginForm />
    </Suspense>
  );
}
