"use client";

import { useState, useEffect, Suspense } from "react";
import { useRouter } from "next/navigation";

/**
 * Public staff/admin "Forgot password" recovery page — WhatsApp OTP based.
 * Complete integrated flow: email → WhatsApp OTP → (automatic) new-password
 * screen → success → normal login (password + WhatsApp MFA).
 *
 * Security: the single-use reset token lives ONLY in React state (never
 * localStorage/sessionStorage) and is cleared on success. A page refresh
 * loses it by design — the user must restart the recovery request.
 */

type Lang = "en" | "ar";

const T = {
  en: {
    title: "Reset staff / admin password via WhatsApp",
    emailLabel: "Account email",
    emailCta: "Send code via WhatsApp",
    emailIntro: "Enter your account email. If it matches a staff or admin account, a 6-digit code will be sent to the WhatsApp number already registered for it.",
    otpLabel: "6-digit code",
    verifyBtn: "Verify code",
    otpIntro: "Enter the code sent to",
    otpRules: "The code expires in 5 minutes and can be used once.",
    resend: (s: number) => (s > 0 ? `Resend code in ${s}s` : "Resend code"),
    pwLabel: "New password",
    confirmLabel: "Confirm new password",
    pwCta: "Reset Password",
    pwRules: "Minimum 8 characters.",
    pwIntro: "Set a new password. Your other active sessions will be signed out.",
    mismatch: "Passwords do not match.",
    refreshNote: "Note: refreshing this page restarts the recovery process (the secure reset token is kept in memory only).",
    doneTitle: "Password reset successful",
    doneBody: "Your password has been updated and all previous sessions were signed out. Sign in with your new password — the usual WhatsApp verification code will follow.",
    doneCta: "Continue to Login",
    back: "← Back to sign in",
    sending: "Sending…", verifying: "Verifying…", updating: "Updating…",
    errNetwork: "Network error. Please try again.",
    errGeneric: "Could not complete the request. Please try again later.",
  },
  ar: {
    title: "إعادة تعيين كلمة مرور الموظفين / الإدارة عبر واتساب",
    emailLabel: "البريد الإلكتروني للحساب",
    emailCta: "إرسال الرمز عبر واتساب",
    emailIntro: "أدخل البريد الإلكتروني لحسابك. إذا كان مطابقاً لحساب موظف أو إدارة، سيتم إرسال رمز من 6 أرقام إلى رقم الواتساب المسجل لهذا الحساب.",
    otpLabel: "رمز من 6 أرقام",
    verifyBtn: "تحقق",
    otpIntro: "أدخل الرمز المرسل إلى",
    otpRules: "الرمز صالح لمدة 5 دقائق ويمكن استخدامه مرة واحدة.",
    resend: (s: number) => (s > 0 ? `إعادة الإرسال بعد ${s} ثانية` : "إعادة إرسال الرمز"),
    pwLabel: "كلمة المرور الجديدة",
    confirmLabel: "تأكيد كلمة المرور الجديدة",
    pwCta: "إعادة تعيين كلمة المرور",
    pwRules: "8 أحرف على الأقل.",
    pwIntro: "قم بتعيين كلمة مرور جديدة. سيتم تسجيل الخروج من جميع الجلسات النشطة الأخرى.",
    mismatch: "كلمتا المرور غير متطابقتين.",
    refreshNote: "ملاحظة: تحديث هذه الصفحة يعيد بدء عملية الاستعادة (رمز الاستعادة الآمن محفوظ في الذاكرة فقط).",
    doneTitle: "تم إعادة تعيين كلمة المرور بنجاح",
    doneBody: "تم تحديث كلمة المرور الخاصة بك وتسجيل الخروج من جميع الجلسات السابقة. سجّل الدخول بكلمة المرور الجديدة — سيتم إرسال رمز التحقق عبر واتساب كالمعتاد.",
    doneCta: "المتابعة لتسجيل الدخول",
    back: "→ العودة لتسجيل الدخول",
    sending: "جارٍ الإرسال…", verifying: "جارٍ التحقق…", updating: "جارٍ التحديث…",
    errNetwork: "خطأ في الشبكة. حاول مرة أخرى.",
    errGeneric: "تعذر إكمال الطلب. حاول مرة أخرى لاحقاً.",
  },
};

function ForgotPasswordForm() {
  const router = useRouter();
  const [lang, setLang] = useState<Lang>("en");
  const t = T[lang];
  const rtl = lang === "ar";

  const [email, setEmail] = useState("");
  const [code, setCode] = useState("");
  const [password, setPassword] = useState("");
  const [confirm, setConfirm] = useState("");
  const [phoneMasked, setPhoneMasked] = useState("");
  const [resetToken, setResetToken] = useState(""); // in-memory ONLY — never persisted
  const [stage, setStage] = useState<"email" | "otp" | "password" | "done">("email");
  const [error, setError] = useState("");
  const [info, setInfo] = useState("");
  const [loading, setLoading] = useState(false);
  const [resendIn, setResendIn] = useState(0);
  const [showPw, setShowPw] = useState(false);

  useEffect(() => {
    if (resendIn <= 0) return;
    const t2 = setTimeout(() => setResendIn((s) => s - 1), 1000);
    return () => clearTimeout(t2);
  }, [resendIn]);

  // Clear every temporary value (token, OTP, passwords) on success or cancel.
  function clearSensitive(nextStage: "email" | "done") {
    setResetToken("");
    setCode("");
    setPassword("");
    setConfirm("");
    setStage(nextStage);
  }

  function cancelFlow() {
    clearSensitive("email");
    setError(""); setInfo(""); setPhoneMasked("");
  }

  async function submitEmail(e: React.FormEvent) {
    e.preventDefault();
    if (loading) return;
    setError(""); setInfo(""); setLoading(true);
    try {
      const res = await fetch("/api/auth/password-reset/whatsapp/request", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ email }),
      });
      const data = await res.json();
      if (data.success && data.data?.sent) {
        setPhoneMasked(data.data.phoneMasked || "");
        setStage("otp");
        setResendIn(60);
        setInfo(t.otpIntro + (data.data.phoneMasked ? ` ${data.data.phoneMasked}.` : "."));
      } else {
        setError(t.errGeneric);
      }
    } catch { setError(t.errNetwork); }
    finally { setLoading(false); }
  }

  async function resend() {
    if (loading || resendIn > 0) return;
    setError(""); setLoading(true);
    try {
      const res = await fetch("/api/auth/password-reset/whatsapp/resend", { method: "POST" });
      const data = await res.json();
      if (data.success) setResendIn(60);
      else setError(data.error || t.errGeneric);
    } catch { setError(t.errNetwork); }
    finally { setLoading(false); }
  }

  async function submitCode(e: React.FormEvent) {
    e.preventDefault();
    if (loading) return;
    setError(""); setLoading(true);
    try {
      const res = await fetch("/api/auth/password-reset/whatsapp/verify", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ code }),
      });
      const data = await res.json();
      if (data.success && data.data?.resetToken) {
        // Token kept in memory only — the flow continues automatically on the
        // SAME page with the new-password screen.
        setResetToken(data.data.resetToken);
        setStage("password");
      } else setError(data.error || t.errGeneric);
    } catch { setError(t.errNetwork); }
    finally { setLoading(false); }
  }

  async function submitPassword(e: React.FormEvent) {
    e.preventDefault();
    if (loading) return;
    if (password !== confirm) { setError(t.mismatch); return; }
    setError(""); setLoading(true);
    try {
      const res = await fetch("/api/auth/password-reset/reset", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ token: resetToken, password, confirm }),
      });
      const data = await res.json();
      if (data.success) {
        clearSensitive("done"); // token + inputs cleared on success
      } else setError(data.error || t.errGeneric);
    } catch { setError(t.errNetwork); }
    finally { setLoading(false); }
  }

  const inputCls = "w-full bg-white border border-gray-300 text-gray-900 text-sm px-4 py-3 rounded-lg placeholder:text-gray-400 focus:outline-none focus:ring-2 focus:ring-blue-500";
  const btn = (enabled: boolean) =>
    `w-full py-3.5 rounded-lg text-sm font-bold tracking-wide transition-all ${!enabled ? "bg-gray-200 text-gray-500 cursor-not-allowed" : "bg-blue-600 text-white hover:bg-blue-700"}`;

  return (
    <div dir={rtl ? "rtl" : "ltr"} className="min-h-screen bg-gray-50 flex items-center justify-center px-4">
      <div className="w-full max-w-md">
        <div className="text-center mb-6 flex items-center justify-between">
          <span className="font-bold text-2xl text-gray-900 tracking-wide">AL-NASSIM</span>
          <button type="button" onClick={() => setLang(rtl ? "en" : "ar")} className="text-xs text-gray-500 hover:text-gray-700 border border-gray-300 rounded px-2 py-1">
            {rtl ? "English" : "العربية"}
          </button>
        </div>
        <div className="text-center mb-6">
          <p className="text-gray-500 text-sm">{t.title}</p>
        </div>
        <div className="bg-white rounded-2xl shadow-xl p-8 border border-gray-200">
          {error && <div className="mb-5 bg-red-50 border border-red-200 rounded-lg p-3 text-red-700 text-sm">{error}</div>}
          {info && stage === "otp" && <div className="mb-5 bg-blue-50 border border-blue-200 rounded-lg p-3 text-blue-800 text-sm">{info}</div>}

          {stage === "email" && (
            <form onSubmit={submitEmail} className="space-y-5">
              <p className="text-gray-500 text-sm">{t.emailIntro}</p>
              <div>
                <label className="block text-xs font-semibold text-gray-400 uppercase tracking-wide mb-1.5">{t.emailLabel}</label>
                <input type="email" value={email} onChange={(e) => setEmail(e.target.value)} required autoComplete="email" className={inputCls} placeholder="admin@alnassim.com" />
              </div>
              <button type="submit" disabled={loading} className={btn(!loading)}>{loading ? t.sending : t.emailCta}</button>
            </form>
          )}

          {stage === "otp" && (
            <form onSubmit={submitCode} className="space-y-5">
              <div>
                <label className="block text-xs font-semibold text-gray-400 uppercase tracking-wide mb-1.5">{t.otpLabel}</label>
                <input type="text" inputMode="numeric" pattern="\d{6}" maxLength={6} value={code}
                  onChange={(e) => setCode(e.target.value.replace(/\D/g, "").slice(0, 6))} required autoComplete="one-time-code"
                  className="w-full bg-white border border-gray-300 text-gray-900 text-2xl tracking-[0.5em] text-center px-4 py-3 rounded-lg font-mono placeholder:text-gray-400" placeholder="••••••" />
              </div>
              <button type="submit" disabled={loading || code.length !== 6} className={btn(!loading && code.length === 6)}>{t.verifying}</button>
              <div className="text-center">
                <button type="button" onClick={resend} disabled={resendIn > 0 || loading} className={`text-xs ${resendIn > 0 ? "text-gray-600 cursor-not-allowed" : "text-blue-400 hover:text-blue-300"}`}>
                  {t.resend(resendIn)}
                </button>
              </div>
            </form>
          )}

          {stage === "password" && (
            <form onSubmit={submitPassword} className="space-y-5">
              <p className="text-gray-500 text-sm">{t.pwIntro}</p>
              <div>
                <label className="block text-xs font-semibold text-gray-400 uppercase tracking-wide mb-1.5">{t.pwLabel}</label>
                <div className="relative">
                  <input type={showPw ? "text" : "password"} value={password} onChange={(e) => setPassword(e.target.value)} required minLength={8}
                    autoComplete="new-password" className={`${inputCls} pr-12`} placeholder="••••••••" />
                  <button type="button" onClick={() => setShowPw(!showPw)} className="absolute right-3 top-1/2 -translate-y-1/2 text-gray-400 hover:text-gray-200">
                    {showPw ? "🙈" : "👁"}
                  </button>
                </div>
                <p className="text-xs text-gray-500 mt-1">{t.pwRules}</p>
              </div>
              <div>
                <label className="block text-xs font-semibold text-gray-400 uppercase tracking-wide mb-1.5">{t.confirmLabel}</label>
                <input type={showPw ? "text" : "password"} value={confirm} onChange={(e) => setConfirm(e.target.value)} required minLength={8}
                  autoComplete="new-password" className={inputCls} placeholder="••••••••" />
              </div>
              <button type="submit" disabled={loading} className={btn(!loading)}>{loading ? t.updating : t.pwCta}</button>
              <p className="text-xs text-gray-600">{t.refreshNote}</p>
            </form>
          )}

          {stage === "done" && (
            <div className="space-y-5 text-center">
              <p className="text-green-400 text-sm font-semibold">{t.doneTitle}</p>
              <p className="text-gray-500 text-sm">{t.doneBody}</p>
              <button type="button" onClick={() => router.push("/admin/login")} className="w-full py-3.5 rounded-lg text-sm font-bold bg-blue-600 text-white hover:bg-blue-700">
                {t.doneCta}
              </button>
            </div>
          )}

          {stage !== "done" && (
            <div className="mt-6 pt-6 border-t border-gray-200 text-center">
              <a href="/admin/login" className="text-xs text-gray-500 hover:text-gray-700">{t.back}</a>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}

export default function ForgotPasswordPage() {
  return (
    <Suspense fallback={<div className="min-h-screen bg-gray-50 flex items-center justify-center text-gray-500">Loading…</div>}>
      <ForgotPasswordForm />
    </Suspense>
  );
}
