import { Link, useNavigate, type LinkProps } from "@tanstack/react-router";
import { useEffect, useId, useRef, useState } from "react";
import { LogOut, User as UserIcon, UserPlus, LayoutDashboard, Menu, X } from "lucide-react";
import { useAuth } from "@/hooks/use-auth";
import { ThemeToggle } from "@/components/ThemeToggle";

const linkCls =
  "rounded-lg px-3 py-2 text-muted-foreground transition-colors hover:bg-muted hover:text-foreground";
const activeCls = { className: "rounded-lg px-3 py-2 text-foreground bg-muted" };

export function Nav() {
  const { user, displayName, loading, signOut } = useAuth();
  const navigate = useNavigate();
  const [open, setOpen] = useState(false);
  const menuId = useId();
  const menuButtonRef = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        setOpen(false);
        menuButtonRef.current?.focus();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [open]);

  const handleSignOut = async () => {
    await signOut();
    setOpen(false);
    // Anonymous-first: signing out returns to the public homepage, not a login wall.
    navigate({ to: "/", replace: true });
  };

  return (
    <header className="sticky top-0 z-40 border-b border-border/50 glass">
      <div className="mx-auto flex max-w-6xl items-center justify-between px-4 py-4 sm:px-6">
        <Link to="/" className="flex items-center gap-2 group">
          <img
            src="/hmx-logo.png"
            alt="HMX Share"
            className="h-9 w-auto rounded-xl object-contain transition-transform group-hover:scale-105"
          />
        </Link>

        <nav className="flex items-center gap-1 text-sm sm:gap-2">
          <Link to="/upload" className={linkCls} activeProps={activeCls}>
            Upload
          </Link>
          <Link
            to="/download"
            search={{ code: undefined }}
            className={linkCls}
            activeProps={activeCls}
          >
            Download
          </Link>

          <ThemeToggle />
          {!loading && !user && (
            <>
              <Link
                to="/signup"
                aria-label="Sign Up"
                className="ml-1 inline-flex items-center gap-1.5 rounded-lg px-2 py-2 text-xs font-medium text-muted-foreground transition-colors hover:bg-muted hover:text-foreground sm:px-3 sm:text-sm"
              >
                <UserPlus className="h-4 w-4" />
                <span className="hidden sm:inline">Sign Up</span>
              </Link>
              <Link
                to="/signin"
                className="ml-1 inline-flex items-center gap-1.5 rounded-lg bg-gradient-to-r from-[oklch(0.72_0.19_285)] to-[oklch(0.78_0.16_200)] px-3 py-2 text-xs font-semibold text-primary-foreground shadow-lg transition-transform [touch-action:manipulation] active:scale-95 sm:text-sm"
              >
                <UserIcon className="h-4 w-4" />
                <span className="inline">Sign In</span>
              </Link>
            </>
          )}

          {!loading && user && (
            <div className="relative">
              <button
                ref={menuButtonRef}
                type="button"
                onClick={() => setOpen((v) => !v)}
                aria-label="Account menu"
                aria-expanded={open}
                aria-haspopup="menu"
                aria-controls={menuId}
                className="ml-1 inline-flex items-center gap-1.5 rounded-lg border border-border/60 bg-muted/40 px-2.5 py-2 text-xs font-semibold transition-colors hover:bg-muted sm:text-sm"
              >
                <span className="grid h-6 w-6 place-items-center rounded-full bg-gradient-to-br from-[oklch(0.72_0.19_285)] to-[oklch(0.78_0.16_200)] text-[11px] font-bold text-primary-foreground">
                  {displayName.charAt(0).toUpperCase()}
                </span>
                <span className="hidden max-w-[7rem] truncate sm:inline">{displayName}</span>
                {open ? <X className="h-4 w-4" /> : <Menu className="h-4 w-4" />}
              </button>

              {open && (
                <>
                  <div
                    className="fixed inset-0 z-10"
                    aria-hidden="true"
                    onClick={() => setOpen(false)}
                  />
                  <div
                    id={menuId}
                    role="menu"
                    className="absolute right-0 z-20 mt-2 w-52 overflow-hidden rounded-2xl border border-border/60 glass p-1.5 shadow-xl"
                  >
                    <MenuLink to="/dashboard" onClick={() => setOpen(false)}>
                      <LayoutDashboard className="h-4 w-4" /> Dashboard
                    </MenuLink>
                    <MenuLink to="/transfers" onClick={() => setOpen(false)}>
                      My Transfers
                    </MenuLink>
                    <MenuLink to="/downloads" onClick={() => setOpen(false)}>
                      Downloads
                    </MenuLink>
                    <MenuLink to="/settings" onClick={() => setOpen(false)}>
                      Settings
                    </MenuLink>
                    <button
                      type="button"
                      role="menuitem"
                      onClick={handleSignOut}
                      className="flex w-full items-center gap-2 rounded-lg px-3 py-2 text-left text-sm text-destructive transition-colors hover:bg-destructive/10"
                    >
                      <LogOut className="h-4 w-4" /> Sign out
                    </button>
                  </div>
                </>
              )}
            </div>
          )}
        </nav>
      </div>
    </header>
  );
}

function MenuLink({
  to,
  onClick,
  children,
}: {
  to: NonNullable<LinkProps["to"]>;
  onClick: () => void;
  children: React.ReactNode;
}) {
  return (
    <Link
      to={to}
      role="menuitem"
      onClick={onClick}
      className="flex items-center gap-2 rounded-lg px-3 py-2 text-sm text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
      activeProps={{
        className: "flex items-center gap-2 rounded-lg px-3 py-2 text-sm text-foreground bg-muted",
      }}
    >
      {children}
    </Link>
  );
}
