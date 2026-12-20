REVOKE ALL ON SCHEMA environments FROM PUBLIC;
GRANT USAGE ON SCHEMA environments TO factory, qa_api, qa_runner, registry_admin;

CREATE TABLE environments.versions (
  environment text NOT NULL CHECK (environment IN ('stage', 'demo-a')),
  version_no integer NOT NULL CHECK (version_no >= 1),
  url text NOT NULL CHECK (url ~ '\Ahttps://[a-z0-9.-]+(:[0-9]{1,5})?\Z'),
  commit_sha text NOT NULL CHECK (commit_sha ~ '\A[0-9a-f]{40}\Z'),
  base_sha text CHECK (base_sha ~ '\A[0-9a-f]{40}\Z' AND base_sha <> commit_sha),
  change text NOT NULL CHECK (change IN ('register', 'release', 'rollback')),
  release_ref text CHECK (release_ref ~ '\Arel_[A-Za-z0-9]{1,60}\Z'),
  source text NOT NULL CHECK (source IN ('admin', 'factory')),
  registered_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (environment, version_no),
  UNIQUE (environment, release_ref),
  CHECK (
    source = 'admin' AND change = 'register' AND release_ref IS NULL
    OR source = 'factory' AND environment = 'stage' AND change IN ('release', 'rollback') AND release_ref IS NOT NULL
  ),
  CHECK (environment <> 'demo-a' OR base_sha IS NOT NULL)
);

CREATE FUNCTION environments.current()
RETURNS TABLE (
  environment text,
  version_no integer,
  url text,
  commit_sha text,
  base_sha text,
  change text,
  release_ref text,
  source text,
  registered_at timestamptz
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  PERFORM access.caller(ARRAY['factory', 'qa', 'qa_runner', 'admin']);
  RETURN QUERY
    SELECT DISTINCT ON (v.environment)
      v.environment, v.version_no, v.url, v.commit_sha, v.base_sha, v.change, v.release_ref, v.source, v.registered_at
    FROM environments.versions AS v
    ORDER BY v.environment, v.version_no DESC;
END
$$;
REVOKE ALL ON FUNCTION environments.current() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION environments.current() TO factory, qa_api, qa_runner, registry_admin;

CREATE FUNCTION environments.register(
  p_environment text,
  p_url text,
  p_commit_sha text,
  p_base_sha text,
  p_change text,
  p_release_ref text
)
RETURNS integer
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  c access.applications := access.caller(ARRAY['admin', 'factory']);
  v_previous environments.versions;
  v_current environments.versions;
  v_version integer;
BEGIN
  IF p_environment IS NULL OR p_environment NOT IN ('stage', 'demo-a')
    OR p_url IS NULL OR p_url !~ '\Ahttps://[a-z0-9.-]+(:[0-9]{1,5})?\Z'
    OR p_commit_sha IS NULL OR p_commit_sha !~ '\A[0-9a-f]{40}\Z'
    OR p_base_sha IS NOT NULL AND (p_base_sha !~ '\A[0-9a-f]{40}\Z' OR p_base_sha = p_commit_sha)
    OR c.app = 'admin' AND (
      p_change IS DISTINCT FROM 'register' OR p_release_ref IS NOT NULL
      OR p_environment = 'demo-a' AND p_base_sha IS NULL
    )
    OR c.app = 'factory' AND (
      p_environment <> 'stage' OR p_change IS NULL OR p_change NOT IN ('release', 'rollback')
      OR p_base_sha IS NOT NULL OR p_release_ref IS NULL OR p_release_ref !~ '\Arel_[A-Za-z0-9]{1,60}\Z'
    )
  THEN
    RAISE EXCEPTION 'неверные аргументы' USING ERRCODE = '22023';
  END IF;
  PERFORM pg_advisory_xact_lock(hashtext('environments.' || p_environment));
  IF c.app = 'factory' THEN
    SELECT * INTO v_previous FROM environments.versions AS v
    WHERE v.environment = p_environment AND v.release_ref = p_release_ref;
    IF FOUND THEN
      IF v_previous.url = p_url AND v_previous.commit_sha = p_commit_sha AND v_previous.change = p_change THEN
        RETURN v_previous.version_no;
      END IF;
      RAISE EXCEPTION 'release_ref уже записан с другими данными' USING ERRCODE = '22023';
    END IF;
  END IF;
  SELECT * INTO v_current FROM environments.versions AS v
  WHERE v.environment = p_environment
  ORDER BY v.version_no DESC
  LIMIT 1;
  IF c.app = 'factory' AND (NOT FOUND OR v_current.url <> p_url) THEN
    RAISE EXCEPTION 'нет текущей версии или адрес отличается' USING ERRCODE = '22023';
  END IF;
  INSERT INTO environments.versions (environment, version_no, url, commit_sha, base_sha, change, release_ref, source)
  VALUES (
    p_environment,
    coalesce(v_current.version_no, 0) + 1,
    p_url,
    p_commit_sha,
    CASE
      WHEN p_base_sha IS NOT NULL THEN p_base_sha
      WHEN v_current.commit_sha = p_commit_sha THEN v_current.base_sha
      ELSE v_current.commit_sha
    END,
    p_change,
    p_release_ref,
    c.app
  )
  RETURNING version_no INTO v_version;
  RETURN v_version;
END
$$;
REVOKE ALL ON FUNCTION environments.register(text, text, text, text, text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION environments.register(text, text, text, text, text, text) TO factory, registry_admin;
