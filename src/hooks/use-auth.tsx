import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useState,
  type ReactNode,
} from "react";
import { useQueryClient } from "@tanstack/react-query";
import type { Session, User } from "@supabase/supabase-js";
import { supabase } from "@/integrations/supabase/client";
import { ensureProfileConflictSafe, type AuthProfile } from "@/lib/auth-helpers";

export type Profile = AuthProfile;

interface AuthContextValue {
  session: Session | null;
  user: User | null;
  profile: Profile | null;
  loading: boolean;
  displayName: string;
  refreshProfile: () => Promise<void>;
  signOut: () => Promise<void>;
}

const AuthContext = createContext<AuthContextValue | undefined>(undefined);

async function ensureProfile(user: User): Promise<Profile | null> {
  return ensureProfileConflictSafe(user, {
    selectById: async (id) => {
      const { data, error } = await supabase
        .from("profiles")
        .select("id, display_name, avatar_url, created_at")
        .eq("id", id)
        .maybeSingle();
      return { data: (data as Profile) ?? null, error };
    },
    upsertIgnore: async (row) => {
      const { data, error } = await supabase
        .from("profiles")
        .upsert(row, { onConflict: "id", ignoreDuplicates: true })
        .select("id, display_name, avatar_url, created_at")
        .maybeSingle();
      return { data: (data as Profile) ?? null, error };
    },
  });
}

export function AuthProvider({ children }: { children: ReactNode }) {
  const queryClient = useQueryClient();
  const [session, setSession] = useState<Session | null>(null);
  const [profile, setProfile] = useState<Profile | null>(null);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    let active = true;

    const { data: sub } = supabase.auth.onAuthStateChange((_event, s) => {
      if (!active) return;
      setSession(s);
      if (!s) setProfile(null);
      setLoading(false);
    });

    supabase.auth
      .getSession()
      .then(({ data }) => {
        if (!active) return;
        setSession(data.session);
        setLoading(false);
      })
      .catch(() => {
        if (active) setLoading(false);
      });

    return () => {
      active = false;
      sub.subscription.unsubscribe();
    };
  }, []);

  const currentUser = session?.user ?? null;
  useEffect(() => {
    if (!currentUser) return;
    let active = true;
    ensureProfile(currentUser)
      .then((p) => {
        if (active) setProfile(p);
      })
      .catch(() => {
        if (active) setProfile(null);
      });
    return () => {
      active = false;
    };
  }, [currentUser]);

  const signOut = useCallback(async () => {
    await queryClient.cancelQueries();
    queryClient.clear();
    await supabase.auth.signOut();
    setProfile(null);
  }, [queryClient]);

  const value = useMemo<AuthContextValue>(() => {
    const user = session?.user ?? null;
    return {
      session,
      user,
      profile,
      loading,
      displayName:
        profile?.display_name ??
        (user?.user_metadata?.full_name as string | undefined) ??
        user?.email?.split("@")[0] ??
        "there",
      refreshProfile: async () => {
        if (!user) return;
        const p = await ensureProfile(user);
        setProfile(p);
      },
      signOut,
    };
  }, [session, profile, loading, signOut]);

  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>;
}

export function useAuth() {
  const ctx = useContext(AuthContext);
  if (!ctx) throw new Error("useAuth must be used within AuthProvider");
  return ctx;
}
