-- Smart upload packaging: explicit transfer type
-- Distinguishes a direct original-file transfer from a ZIP archive transfer.
-- Existing rows are all archives, so the default backfills safely.

ALTER TABLE public.transfers
  ADD COLUMN IF NOT EXISTS transfer_type TEXT NOT NULL DEFAULT 'zip_archive';

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'transfers_transfer_type_check'
  ) THEN
    ALTER TABLE public.transfers
      ADD CONSTRAINT transfers_transfer_type_check
      CHECK (transfer_type IN ('original_file', 'zip_archive'));
  END IF;
END $$;

-- Keep transfer_type immutable alongside the other transfer metadata.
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
     OR NEW.file_count IS DISTINCT FROM OLD.file_count
     OR NEW.transfer_type IS DISTINCT FROM OLD.transfer_type THEN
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

-- Return the explicit transfer type to server-side lookup so the public download
-- page never has to guess from the filename.
DROP FUNCTION IF EXISTS public.get_transfer_by_code(TEXT);

CREATE FUNCTION public.get_transfer_by_code(p_code TEXT)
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
  is_manifest BOOLEAN,
  transfer_type TEXT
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
    (t.file_type = 'application/x-hmx-manifest' OR t.storage_path LIKE '%/\_\_hmx\_manifest.json' ESCAPE '\') AS is_manifest,
    t.transfer_type
  FROM public.transfers t
  WHERE t.transfer_code = v_code
    AND t.status = 'active'
    AND t.expires_at > pg_catalog.now()
  LIMIT 1;
END;
$$;

REVOKE ALL ON FUNCTION public.get_transfer_by_code(TEXT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.get_transfer_by_code(TEXT) TO service_role;
