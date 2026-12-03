-- Phase 1 (P1-05): Automatic profile creation trigger for new auth.users
-- SAFE LOCAL MIGRATION ONLY — Do NOT apply automatically to live Supabase without owner approval.
-- Dependencies: Requires baseline migration 20260812155458_1c9af517-c546-4d5e-84db-25c247b89927.sql (public.profiles).
--
-- =============================================================================
-- ROLLBACK / RECOVERY INSTRUCTIONS:
--   DROP TRIGGER IF EXISTS on_auth_user_created ON auth.users;
--   DROP FUNCTION IF EXISTS public.handle_new_user();
-- =============================================================================

CREATE OR REPLACE FUNCTION public.handle_new_user()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_display_name TEXT;
  v_avatar_url TEXT;
BEGIN
  v_display_name := pg_catalog.coalesce(
    NULLIF(pg_catalog.btrim(NEW.raw_user_meta_data ->> 'full_name'), ''),
    NULLIF(pg_catalog.btrim(NEW.raw_user_meta_data ->> 'name'), ''),
    NULLIF(pg_catalog.split_part(pg_catalog.coalesce(NEW.email, ''), '@', 1), '')
  );
  v_avatar_url := NULLIF(pg_catalog.btrim(NEW.raw_user_meta_data ->> 'avatar_url'), '');

  INSERT INTO public.profiles (id, display_name, avatar_url)
  VALUES (NEW.id, v_display_name, v_avatar_url)
  ON CONFLICT (id) DO NOTHING;

  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION public.handle_new_user() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.handle_new_user() TO service_role;

DROP TRIGGER IF EXISTS on_auth_user_created ON auth.users;
CREATE TRIGGER on_auth_user_created
  AFTER INSERT ON auth.users
  FOR EACH ROW
  EXECUTE FUNCTION public.handle_new_user();

-- Idempotent backfill for any existing auth.users rows missing a public.profiles row
INSERT INTO public.profiles (id, display_name, avatar_url)
SELECT
  u.id,
  pg_catalog.coalesce(
    NULLIF(pg_catalog.btrim(u.raw_user_meta_data ->> 'full_name'), ''),
    NULLIF(pg_catalog.btrim(u.raw_user_meta_data ->> 'name'), ''),
    NULLIF(pg_catalog.split_part(pg_catalog.coalesce(u.email, ''), '@', 1), '')
  ),
  NULLIF(pg_catalog.btrim(u.raw_user_meta_data ->> 'avatar_url'), '')
FROM auth.users u
ON CONFLICT (id) DO NOTHING;
