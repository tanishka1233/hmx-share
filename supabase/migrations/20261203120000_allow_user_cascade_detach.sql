-- Phase 1 correction: allow auth user deletion to detach transfers via FK ON DELETE SET NULL.
-- Forbids user_id reassignment; all other immutability and status rules unchanged.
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

REVOKE ALL ON FUNCTION public.enforce_transfer_update_rules() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.enforce_transfer_update_rules() TO service_role;
