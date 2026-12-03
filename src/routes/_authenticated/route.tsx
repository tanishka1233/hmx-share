import { createFileRoute, Outlet, redirect } from "@tanstack/react-router";
import { supabase } from "@/integrations/supabase/client";
import { isNetworkAuthError } from "@/lib/auth-helpers";

export const Route = createFileRoute("/_authenticated")({
  ssr: false,
  beforeLoad: async () => {
    try {
      const { data, error } = await supabase.auth.getUser();
      if (!error && data.user) {
        return { user: data.user };
      }

      if (error && isNetworkAuthError(error)) {
        const { data: sessionData } = await supabase.auth.getSession();
        if (sessionData.session?.user) {
          return { user: sessionData.session.user };
        }
        throw new Error(
          "Unable to reach authentication service. Check your connection and try again.",
        );
      }
    } catch (e) {
      if (isNetworkAuthError(e)) {
        const { data: sessionData } = await supabase.auth.getSession();
        if (sessionData.session?.user) {
          return { user: sessionData.session.user };
        }
        throw new Error(
          "Unable to reach authentication service. Check your connection and try again.",
        );
      }
      if (e instanceof Error && e.message.startsWith("Unable to reach authentication service")) {
        throw e;
      }
    }

    throw redirect({ to: "/signin" });
  },
  component: () => <Outlet />,
});
