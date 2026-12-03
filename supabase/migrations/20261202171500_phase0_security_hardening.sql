-- Phase 0 Security Hardening: Single-ZIP Temporary Transfer Architecture
-- Target project: lcqlvichipozynepubnn (Supabase Free Plan: 50 MB / object, 1 GB total)
-- Lifecycle: pending -> active -> expired -> deleted

-- 1) Provision private 'transfers' Storage bucket capped at 50 MB (52,428,800 bytes)
INSERT INTO storage.buckets (id, name, public, file_size_limit)
VALUES ('transfers', 'transfers', false, 52428800)
ON CONFLICT (id) DO UPDATE
SET public = EXCLUDED.public,
    file_size_limit = EXCLUDED.file_size_limit;

-- 2) Remove permissive anonymous/public policies on public.transfers
DROP POLICY IF EXISTS "Anyone can create transfers" ON public.transfers;
DROP POLICY IF EXISTS "Anyone can read active transfers" ON public.transfers;
DROP POLICY IF EXISTS "Anyone can update active transfers" ON public.transfers;
DROP POLICY IF EXISTS "Owners can view their transfers" ON public.transfers;
DROP POLICY IF EXISTS "Owners can update their transfers" ON public.transfers;
DROP POLICY IF EXISTS "Owners can delete their transfers" ON public.transfers;

-- Owners can view only their active or expired transfers (never pending, deleted, storage_path, or uploader_ip)
CREATE POLICY "Owners can view their transfers"
  ON public.transfers FOR SELECT
  TO authenticated
  USING (
    user_id = (SELECT auth.uid())
    AND status IN ('active', 'expired')
  );

-- Direct client INSERT/UPDATE/DELETE on public.transfers are intentionally disallowed.
-- All mutations and deletions run through verified server functions (service_role) after Storage cleanup.

-- Schema, table, and default privilege hardening (least privilege)
REVOKE CREATE ON SCHEMA public FROM PUBLIC, anon, authenticated;
REVOKE USAGE ON SCHEMA public FROM PUBLIC, anon;
GRANT USAGE ON SCHEMA public TO authenticated, service_role;

REVOKE ALL ON public.transfers FROM PUBLIC, anon, authenticated;
GRANT SELECT (
  id,
  transfer_code,
  file_name,
  file_size,
  file_type,
  created_at,
  expires_at,
  download_count,
  status,
  file_count,
  user_id
) ON public.transfers TO authenticated;
GRANT ALL ON public.transfers TO service_role;

REVOKE ALL ON public.profiles FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT, UPDATE ON public.profiles TO authenticated;
GRANT ALL ON public.profiles TO service_role;

DROP POLICY IF EXISTS "Users can view own profile" ON public.profiles;
DROP POLICY IF EXISTS "Users can insert own profile" ON public.profiles;
DROP POLICY IF EXISTS "Users can update own profile" ON public.profiles;
CREATE POLICY "Users can view own profile"
  ON public.profiles FOR SELECT TO authenticated
  USING (id = (SELECT auth.uid()));
CREATE POLICY "Users can insert own profile"
  ON public.profiles FOR INSERT TO authenticated
  WITH CHECK (id = (SELECT auth.uid()));
CREATE POLICY "Users can update own profile"
  ON public.profiles FOR UPDATE TO authenticated
  USING (id = (SELECT auth.uid()))
  WITH CHECK (id = (SELECT auth.uid()));

REVOKE ALL ON public.download_history FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT, DELETE ON public.download_history TO authenticated;
GRANT ALL ON public.download_history TO service_role;

DROP POLICY IF EXISTS "Users can view own downloads" ON public.download_history;
DROP POLICY IF EXISTS "Users can insert own downloads" ON public.download_history;
DROP POLICY IF EXISTS "Users can delete own downloads" ON public.download_history;
CREATE POLICY "Users can view own downloads"
  ON public.download_history FOR SELECT TO authenticated
  USING (user_id = (SELECT auth.uid()));
CREATE POLICY "Users can insert own downloads"
  ON public.download_history FOR INSERT TO authenticated
  WITH CHECK (user_id = (SELECT auth.uid()));
CREATE POLICY "Users can delete own downloads"
  ON public.download_history FOR DELETE TO authenticated
  USING (user_id = (SELECT auth.uid()));

ALTER DEFAULT PRIVILEGES IN SCHEMA public
  REVOKE ALL ON TABLES FROM PUBLIC, anon, authenticated;
ALTER DEFAULT PRIVILEGES IN SCHEMA public
  REVOKE ALL ON SEQUENCES FROM PUBLIC, anon, authenticated;
ALTER DEFAULT PRIVILEGES IN SCHEMA public
  REVOKE EXECUTE ON FUNCTIONS FROM PUBLIC, anon, authenticated;

-- 3) Integrity constraints & helpful indexes (idempotent)
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'transfers_file_size_check') THEN
    ALTER TABLE public.transfers
      ADD CONSTRAINT transfers_file_size_check CHECK (file_size > 0 AND file_size <= 52428800);
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'transfers_file_count_check') THEN
    ALTER TABLE public.transfers
      ADD CONSTRAINT transfers_file_count_check CHECK (file_count >= 1);
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'transfers_download_count_check') THEN
    ALTER TABLE public.transfers
      ADD CONSTRAINT transfers_download_count_check CHECK (download_count >= 0);
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'transfers_status_check') THEN
    ALTER TABLE public.transfers
      ADD CONSTRAINT transfers_status_check CHECK (status IN ('pending', 'active', 'expired', 'deleted'));
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'transfers_code_format_check') THEN
    ALTER TABLE public.transfers
      ADD CONSTRAINT transfers_code_format_check CHECK (transfer_code ~ '^HMX-[A-HJ-NP-Z2-9]{6}$');
  END IF;
END $$;

CREATE INDEX IF NOT EXISTS transfers_cleanup_idx
  ON public.transfers (expires_at)
  WHERE status <> 'deleted';

CREATE INDEX IF NOT EXISTS transfers_user_created_idx
  ON public.transfers (user_id, created_at DESC)
  WHERE user_id IS NOT NULL;

-- 4) Enforce non-resurrectable status transitions & immutable metadata
CREATE OR REPLACE FUNCTION public.enforce_transfer_update_rules()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = ''
AS $$
BEGIN
  -- Deleted is strictly terminal
  IF OLD.status = 'deleted' THEN
    RAISE EXCEPTION 'Deleted transfers cannot be modified or resurrected';
  END IF;

  -- Immutable metadata cannot be tampered with after creation
  IF NEW.id IS DISTINCT FROM OLD.id
     OR NEW.transfer_code IS DISTINCT FROM OLD.transfer_code
     OR NEW.storage_path IS DISTINCT FROM OLD.storage_path
     OR NEW.created_at IS DISTINCT FROM OLD.created_at
     -- Allow FK ON DELETE SET NULL when an auth user is removed; still forbid reassignment.
     OR (NEW.user_id IS DISTINCT FROM OLD.user_id
         AND NOT (OLD.user_id IS NOT NULL AND NEW.user_id IS NULL))
     OR NEW.file_name IS DISTINCT FROM OLD.file_name
     OR NEW.file_size IS DISTINCT FROM OLD.file_size
     OR NEW.file_type IS DISTINCT FROM OLD.file_type
     OR NEW.file_count IS DISTINCT FROM OLD.file_count THEN
    RAISE EXCEPTION 'Immutable transfer attributes cannot be changed';
  END IF;

  IF NEW.status NOT IN ('pending', 'active', 'expired', 'deleted') THEN
    RAISE EXCEPTION 'Invalid transfer status: %', NEW.status;
  END IF;

  -- Allowed state machine transitions:
  -- pending -> pending | active | expired | deleted
  -- active  -> active | expired | deleted
  -- expired -> deleted
  -- deleted -> (none)
  IF OLD.status = 'pending' AND NEW.status NOT IN ('pending', 'active', 'expired', 'deleted') THEN
    RAISE EXCEPTION 'Invalid status transition from pending to %', NEW.status;
  END IF;

  IF OLD.status = 'active' AND NEW.status NOT IN ('active', 'expired', 'deleted') THEN
    RAISE EXCEPTION 'Invalid status transition from active to %', NEW.status;
  END IF;

  IF OLD.status = 'expired' AND NEW.status NOT IN ('expired', 'deleted') THEN
    RAISE EXCEPTION 'Expired transfers cannot be transitioned to %', NEW.status;
  END IF;

  -- Expiry timestamp updates: pending -> active activation, pending -> expired cancel, or active expiry extension
  IF NEW.expires_at IS DISTINCT FROM OLD.expires_at THEN
    IF OLD.status = 'pending' AND NEW.status = 'active' THEN
      IF NEW.expires_at <= pg_catalog.now() THEN
        RAISE EXCEPTION 'Activated transfer expires_at must be in the future';
      END IF;
    ELSIF OLD.status = 'pending' AND NEW.status = 'expired' THEN
      IF NEW.expires_at > pg_catalog.now() THEN
        RAISE EXCEPTION 'Expired transfer expires_at cannot be in the future';
      END IF;
    ELSIF OLD.status = 'active' AND NEW.status = 'active' THEN
      IF OLD.expires_at <= pg_catalog.now() THEN
        RAISE EXCEPTION 'Only active, unexpired transfers can have expiry extended';
      END IF;
      IF NEW.expires_at <= pg_catalog.now() THEN
        RAISE EXCEPTION 'Extended expires_at must be in the future';
      END IF;
    ELSE
      RAISE EXCEPTION 'expires_at cannot be modified in transition % -> %', OLD.status, NEW.status;
    END IF;
  END IF;

  -- Download count increments only on active, unexpired transfers
  IF NEW.download_count IS DISTINCT FROM OLD.download_count THEN
    IF OLD.status <> 'active' OR NEW.status <> 'active' OR OLD.expires_at <= pg_catalog.now() THEN
      RAISE EXCEPTION 'Cannot change download_count on inactive or expired transfer';
    END IF;
    IF NEW.download_count < OLD.download_count THEN
      RAISE EXCEPTION 'download_count cannot decrease';
    END IF;
  END IF;

  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS enforce_transfer_update_rules_trigger ON public.transfers;
CREATE TRIGGER enforce_transfer_update_rules_trigger
  BEFORE UPDATE ON public.transfers
  FOR EACH ROW
  EXECUTE FUNCTION public.enforce_transfer_update_rules();

-- 5) Remove all direct client Storage policies on transfers bucket
-- Pending, active, and expired object deletions use trusted server workflows (service_role)
-- and downloads/uploads use server-minted short-lived signed URLs only.
DROP POLICY IF EXISTS "Anyone can upload to transfers bucket" ON storage.objects;
DROP POLICY IF EXISTS "Anyone can read transfers bucket" ON storage.objects;
DROP POLICY IF EXISTS "Owners can delete their transfer objects" ON storage.objects;
DROP POLICY IF EXISTS "Owners can view their transfer objects" ON storage.objects;

-- 6) Cryptographically secure & server-only SECURITY DEFINER RPCs
CREATE OR REPLACE FUNCTION public.generate_transfer_code()
RETURNS TEXT
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  -- 32 unambiguous characters (exact power of 2 -> unbiased 5-bit mask)
  chars TEXT := 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  rand_bytes BYTEA;
  code TEXT;
  i INT;
  idx INT;
  attempt INT := 0;
BEGIN
  LOOP
    rand_bytes := extensions.gen_random_bytes(6);
    code := 'HMX-';
    FOR i IN 0..5 LOOP
      idx := (pg_catalog.get_byte(rand_bytes, i) & 31) + 1;
      code := code || pg_catalog.substr(chars, idx, 1);
    END LOOP;
    IF NOT EXISTS (SELECT 1 FROM public.transfers WHERE transfer_code = code) THEN
      RETURN code;
    END IF;
    attempt := attempt + 1;
    IF attempt > 20 THEN
      RAISE EXCEPTION 'Could not generate unique transfer code';
    END IF;
  END LOOP;
END;
$$;

CREATE OR REPLACE FUNCTION public.expire_transfers()
RETURNS INT
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  updated_count INT;
BEGIN
  UPDATE public.transfers
    SET status = 'expired'
    WHERE status = 'active' AND expires_at <= pg_catalog.now();
  GET DIAGNOSTICS updated_count = ROW_COUNT;
  RETURN updated_count;
END;
$$;

CREATE OR REPLACE FUNCTION public.get_transfer_by_code(p_code TEXT)
RETURNS TABLE (
  id UUID,
  transfer_code TEXT,
  file_name TEXT,
  file_size BIGINT,
  file_type TEXT,
  created_at TIMESTAMPTZ,
  expires_at TIMESTAMPTZ,
  download_count INTEGER,
  file_count INTEGER,
  is_manifest BOOLEAN
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_code TEXT := pg_catalog.upper(pg_catalog.btrim(COALESCE(p_code, '')));
BEGIN
  IF v_code !~ '^HMX-[A-HJ-NP-Z2-9]{6}$' THEN
    RETURN;
  END IF;

  RETURN QUERY
  SELECT
    t.id,
    t.transfer_code,
    t.file_name,
    t.file_size,
    t.file_type,
    t.created_at,
    t.expires_at,
    t.download_count,
    t.file_count,
    (t.file_type = 'application/x-hmx-manifest' OR t.storage_path LIKE '%/\_\_hmx\_manifest.json' ESCAPE '\') AS is_manifest
  FROM public.transfers t
  WHERE t.transfer_code = v_code
    AND t.status = 'active'
    AND t.expires_at > pg_catalog.now()
  LIMIT 1;
END;
$$;

CREATE OR REPLACE FUNCTION public.increment_download_count(p_code TEXT)
RETURNS INTEGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_code TEXT := pg_catalog.upper(pg_catalog.btrim(COALESCE(p_code, '')));
  v_next INTEGER;
BEGIN
  IF v_code !~ '^HMX-[A-HJ-NP-Z2-9]{6}$' THEN
    RETURN NULL;
  END IF;

  UPDATE public.transfers
  SET download_count = download_count + 1
  WHERE transfer_code = v_code
    AND status = 'active'
    AND expires_at > pg_catalog.now()
  RETURNING download_count INTO v_next;

  RETURN v_next;
END;
$$;

-- Trigger function hardening (empty search_path + minimal EXECUTE grants)
CREATE OR REPLACE FUNCTION public.update_updated_at_column()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = ''
AS $$
BEGIN
  NEW.updated_at = pg_catalog.now();
  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION public.update_updated_at_column() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.update_updated_at_column() TO service_role;

REVOKE ALL ON FUNCTION public.enforce_transfer_update_rules() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.enforce_transfer_update_rules() TO service_role;

-- Server-only RPC privileges (no PUBLIC / anon / authenticated execution)
REVOKE ALL ON FUNCTION public.generate_transfer_code() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.generate_transfer_code() TO service_role;

REVOKE ALL ON FUNCTION public.expire_transfers() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.expire_transfers() TO service_role;

REVOKE ALL ON FUNCTION public.get_transfer_by_code(TEXT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.get_transfer_by_code(TEXT) TO service_role;

REVOKE ALL ON FUNCTION public.increment_download_count(TEXT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.increment_download_count(TEXT) TO service_role;
