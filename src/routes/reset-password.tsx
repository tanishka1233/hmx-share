import { createFileRoute, Link, useNavigate } from "@tanstack/react-router";
import { useEffect, useId, useState } from "react";
import { AlertCircle, Eye, EyeOff, Loader2 } from "lucide-react";
import { toast } from "sonner";
import { AuthShell, fieldCls, primaryBtnCls } from "@/components/AuthShell";
import { supabase } from "@/integrations/supabase/client";
import { parseAuthCallbackError, validatePasswordPair } from "@/lib/auth-helpers";

export const Route = createFileRoute("/reset-password")({
  head: () => ({
    meta: [
      { title: "Set New Password — HMX Share" },
      { name: "description", content: "Choose a new password for your HMX Share account." },
      { property: "og:title", content: "Set New Password — HMX Share" },
      { property: "og:description", content: "Finish resetting your HMX Share password." },
      { property: "og:type", content: "website" },
      { name: "robots", content: "noindex" },
      { name: "twitter:card", content: "summary" },
    ],
  }),
  component: ResetPasswordPage,
});

type RecoveryState = "checking" | "ready" | "invalid";

function ResetPasswordPage() {
  const navigate = useNavigate();
  const passwordId = useId();
  const confirmId = useId();
  const [recoveryState, setRecoveryState] = useState<RecoveryState>("checking");
  const [recoveryError, setRecoveryError] = useState<string | null>(null);
  const [password, setPassword] = useState("");
  const [confirm, setConfirm] = useState("");
  const [show, setShow] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let active = true;
    const linkError = parseAuthCallbackError(window.location.search, window.location.hash);
    if (linkError) {
      setRecoveryError(linkError);
      setRecoveryState("invalid");
      return;
    }

    const { data: sub } = supabase.auth.onAuthStateChange((event, session) => {
      if (!active) return;
      if (event === "PASSWORD_RECOVERY" || session) {
        setRecoveryError(null);
        setRecoveryState("ready");
      }
    });

    supabase.auth
      .getSession()
      .then(({ data, error: sessionErr }) => {
        if (!active) return;
        if (sessionErr || !data.session) {
          setRecoveryError(
            "This password reset link is invalid or has expired. Please request a new one.",
          );
          setRecoveryState("invalid");
          return;
        }
        setRecoveryState("ready");
      })
      .catch(() => {
        if (!active) return;
        setRecoveryError("Could not verify your reset session. Please request a new link.");
        setRecoveryState("invalid");
      });

    return () => {
      active = false;
      sub.subscription.unsubscribe();
    };
  }, []);

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    const pwErr = validatePasswordPair(password, confirm);
    if (pwErr) return setError(pwErr);
    setBusy(true);
    const { error: err } = await supabase.auth.updateUser({ password });
    setBusy(false);
    if (err) return setError(err.message);
    toast.success("Password updated");
    navigate({ to: "/dashboard", replace: true });
  };

  if (recoveryState === "checking") {
    return (
      <AuthShell title="Verifying link" subtitle="Checking your password recovery session…">
        <div className="flex items-center justify-center py-6 text-sm text-muted-foreground">
          <Loader2 className="mr-2 h-4 w-4 animate-spin" /> Verifying recovery link…
        </div>
      </AuthShell>
    );
  }

  if (recoveryState === "invalid") {
    return (
      <AuthShell
        title="Reset link expired"
        subtitle="Request a new password reset link to continue."
        footer={
          <Link to="/signin" className="font-semibold text-primary hover:underline">
            Back to Sign In
          </Link>
        }
      >
        <div className="space-y-4">
          <div className="flex items-start gap-3 rounded-xl border border-destructive/40 bg-destructive/10 p-3 text-xs text-destructive">
            <AlertCircle className="mt-0.5 h-4 w-4 shrink-0" />
            <p>
              {recoveryError ??
                "This password reset link is invalid or has expired. Please request a new one."}
            </p>
          </div>
          <Link to="/forgot-password" className={`${primaryBtnCls} block text-center`}>
            Request a new reset link
          </Link>
        </div>
      </AuthShell>
    );
  }

  return (
    <AuthShell title="Set a new password" subtitle="Choose a strong password you'll remember.">
      <form onSubmit={submit} className="space-y-4">
        <div>
          <label
            htmlFor={passwordId}
            className="mb-1.5 block text-xs font-medium text-muted-foreground"
          >
            New password
          </label>
          <div className="relative">
            <input
              id={passwordId}
              type={show ? "text" : "password"}
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              autoComplete="new-password"
              className={`${fieldCls} pr-11`}
            />
            <button
              type="button"
              onClick={() => setShow((v) => !v)}
              aria-label={show ? "Hide password" : "Show password"}
              className="absolute right-3 top-1/2 -translate-y-1/2 text-muted-foreground hover:text-foreground"
            >
              {show ? <EyeOff className="h-4 w-4" /> : <Eye className="h-4 w-4" />}
            </button>
          </div>
        </div>
        <div>
          <label
            htmlFor={confirmId}
            className="mb-1.5 block text-xs font-medium text-muted-foreground"
          >
            Confirm password
          </label>
          <input
            id={confirmId}
            type={show ? "text" : "password"}
            value={confirm}
            onChange={(e) => setConfirm(e.target.value)}
            autoComplete="new-password"
            className={fieldCls}
          />
        </div>
        {error && (
          <p className="rounded-xl border border-destructive/40 bg-destructive/10 px-3 py-2 text-xs text-destructive">
            {error}
          </p>
        )}
        <button type="submit" disabled={busy} className={primaryBtnCls}>
          {busy ? (
            <span className="inline-flex items-center gap-2">
              <Loader2 className="h-4 w-4 animate-spin" /> Updating…
            </span>
          ) : (
            "Update password"
          )}
        </button>
      </form>
    </AuthShell>
  );
}
