ALTER DEFAULT PRIVILEGES REVOKE EXECUTE ON FUNCTIONS FROM PUBLIC;
REVOKE ALL ON SCHEMA access FROM PUBLIC;
GRANT USAGE ON SCHEMA access TO chat_stage, chat_demo_a, factory, qa_api, qa_runner, registry_admin;

CREATE TABLE access.accounts (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  login text NOT NULL UNIQUE CHECK (login ~ '\A[a-z0-9][a-z0-9._-]{2,31}\Z'),
  display_name text NOT NULL CHECK (char_length(display_name) BETWEEN 1 AND 64),
  kind text NOT NULL CHECK (kind IN ('participant', 'test')),
  state text NOT NULL DEFAULT 'active' CHECK (state IN ('active', 'suspended', 'revoked')),
  password_hash text NOT NULL CHECK (
    password_hash ~ '\A\$scrypt\$ln=14,r=8,p=5\$[A-Za-z0-9+/]{21}[AQgw]\$[A-Za-z0-9+/]{42}[AEIMQUYcgkosw048]\Z'
  ),
  access_version integer NOT NULL DEFAULT 1 CHECK (access_version >= 1),
  suspension_seq integer NOT NULL DEFAULT 0 CHECK (suspension_seq >= 0),
  environment text CHECK (environment IN ('stage', 'demo-a')),
  expires_at timestamptz,
  messages_allowed integer CHECK (messages_allowed IN (0, 1)),
  created_at timestamptz NOT NULL DEFAULT now(),
  created_by text NOT NULL CHECK (created_by IN ('admin', 'qa_runner')),
  CHECK (
    kind = 'participant' AND environment IS NULL AND expires_at IS NULL AND messages_allowed IS NULL
      AND created_by = 'admin' AND left(login, 5) <> 'test-'
    OR kind = 'test' AND environment IS NOT NULL AND expires_at IS NOT NULL AND messages_allowed IS NOT NULL
      AND created_by = 'qa_runner' AND left(login, 5) = 'test-' AND state <> 'suspended'
  )
);

CREATE TABLE access.applications (
  role_name text PRIMARY KEY,
  app text NOT NULL CHECK (app IN ('chat', 'factory', 'qa', 'qa_runner', 'admin')),
  environment text CHECK (environment IN ('stage', 'demo-a')),
  CHECK ((environment IS NOT NULL) = (app = 'chat'))
);

CREATE TABLE access.events (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  at timestamptz NOT NULL DEFAULT now(),
  app text NOT NULL CHECK (app IN ('chat', 'factory', 'qa', 'qa_runner', 'admin')),
  environment text CHECK (environment IN ('stage', 'demo-a')),
  event text NOT NULL CHECK (event IN (
    'login', 'login_denied', 'logout', 'create', 'reset', 'suspend', 'resume', 'revoke', 'paid_stop', 'paid_allow'
  )),
  account_id uuid REFERENCES access.accounts (id),
  result text NOT NULL CHECK (result IN ('ok', 'denied')),
  reason text CHECK (reason IN ('unknown_login', 'wrong_password', 'suspended', 'revoked', 'expired', 'changed')),
  CHECK (
    (environment IS NOT NULL) = (app IN ('chat', 'qa_runner'))
    AND (
      event IN ('login', 'logout') AND app IN ('chat', 'factory', 'qa')
        AND account_id IS NOT NULL AND result = 'ok' AND reason IS NULL
      OR event = 'login_denied' AND app IN ('chat', 'factory', 'qa')
        AND result = 'denied' AND reason IS NOT NULL AND (account_id IS NULL) = (reason = 'unknown_login')
      OR event IN ('create', 'reset', 'suspend', 'resume', 'revoke')
        AND (app = 'admin' OR app = 'qa_runner' AND event IN ('create', 'revoke'))
        AND account_id IS NOT NULL AND result = 'ok' AND reason IS NULL
      OR event IN ('paid_stop', 'paid_allow') AND app = 'admin'
        AND account_id IS NULL AND result = 'ok' AND reason IS NULL
    )
  )
);

CREATE TABLE access.settings (
  id boolean PRIMARY KEY DEFAULT true CHECK (id),
  paid_allowed boolean NOT NULL DEFAULT true,
  paid_changed_at timestamptz NOT NULL DEFAULT now()
);

INSERT INTO access.settings DEFAULT VALUES;

CREATE FUNCTION access.caller(p_apps text[])
RETURNS access.applications
LANGUAGE plpgsql
STABLE
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  c access.applications;
BEGIN
  SELECT * INTO c FROM access.applications AS x WHERE x.role_name = session_user;
  IF NOT FOUND OR NOT c.app = ANY (p_apps) THEN
    RAISE EXCEPTION 'роли % функция недоступна', session_user USING ERRCODE = '42501';
  END IF;
  RETURN c;
END
$$;
REVOKE ALL ON FUNCTION access.caller(text[]) FROM PUBLIC;

CREATE FUNCTION access.visible(a access.accounts, c access.applications)
RETURNS boolean
LANGUAGE sql
STABLE
SET search_path = pg_catalog, pg_temp
AS $$
  SELECT a.kind = 'participant' AND c.app IN ('chat', 'factory', 'qa', 'qa_runner')
    OR a.kind = 'test' AND (c.app = 'qa_runner' OR c.app = 'chat' AND c.environment = a.environment)
$$;
REVOKE ALL ON FUNCTION access.visible(access.accounts, access.applications) FROM PUBLIC;

CREATE FUNCTION access.state_of(a access.accounts)
RETURNS text
LANGUAGE sql
STABLE
SET search_path = pg_catalog, pg_temp
AS $$
  SELECT CASE WHEN a.kind = 'test' AND a.state <> 'revoked' AND a.expires_at <= now() THEN 'expired' ELSE a.state END
$$;
REVOKE ALL ON FUNCTION access.state_of(access.accounts) FROM PUBLIC;

CREATE FUNCTION access.login_lookup(p_login text)
RETURNS TABLE (account_id uuid, password_hash text, access_version integer)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  c access.applications := access.caller(ARRAY['chat', 'factory', 'qa']);
BEGIN
  IF p_login IS NULL THEN
    RAISE EXCEPTION 'p_login не задан' USING ERRCODE = '22023';
  END IF;
  RETURN QUERY
    SELECT a.id, a.password_hash, a.access_version
    FROM access.accounts AS a
    WHERE a.login = p_login AND access.visible(a, c);
END
$$;
REVOKE ALL ON FUNCTION access.login_lookup(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION access.login_lookup(text) TO chat_stage, chat_demo_a, factory, qa_api;

CREATE FUNCTION access.login_finish(p_account_id uuid, p_access_version integer, p_password_ok boolean)
RETURNS TABLE (
  account_id uuid,
  state text,
  access_version integer,
  suspension_seq integer,
  is_test boolean,
  environment text,
  expires_at timestamptz,
  messages_allowed integer,
  display_name text
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  c access.applications := access.caller(ARRAY['chat', 'factory', 'qa']);
  a access.accounts;
  v_reason text;
BEGIN
  IF p_password_ok IS NULL THEN
    RAISE EXCEPTION 'p_password_ok не задан' USING ERRCODE = '22023';
  END IF;
  SELECT * INTO a FROM access.accounts AS x WHERE x.id = p_account_id AND access.visible(x, c) FOR UPDATE;
  IF NOT FOUND THEN
    INSERT INTO access.events (app, environment, event, account_id, result, reason)
    VALUES (c.app, c.environment, 'login_denied', NULL, 'denied', 'unknown_login');
    RETURN;
  END IF;
  v_reason := CASE
    WHEN NOT p_password_ok THEN 'wrong_password'
    WHEN a.state = 'suspended' THEN 'suspended'
    WHEN a.state = 'revoked' THEN 'revoked'
    WHEN access.state_of(a) = 'expired' THEN 'expired'
    WHEN a.access_version IS DISTINCT FROM p_access_version THEN 'changed'
  END;
  IF v_reason IS NOT NULL THEN
    INSERT INTO access.events (app, environment, event, account_id, result, reason)
    VALUES (c.app, c.environment, 'login_denied', a.id, 'denied', v_reason);
    RETURN;
  END IF;
  INSERT INTO access.events (app, environment, event, account_id, result, reason)
  VALUES (c.app, c.environment, 'login', a.id, 'ok', NULL);
  RETURN QUERY SELECT
    a.id, 'active'::text, a.access_version, a.suspension_seq, a.kind = 'test',
    a.environment, a.expires_at, a.messages_allowed, a.display_name;
END
$$;
REVOKE ALL ON FUNCTION access.login_finish(uuid, integer, boolean) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION access.login_finish(uuid, integer, boolean) TO chat_stage, chat_demo_a, factory, qa_api;

CREATE FUNCTION access.record_logout(p_account_id uuid)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  c access.applications := access.caller(ARRAY['chat', 'factory', 'qa']);
BEGIN
  IF p_account_id IS NULL THEN
    RAISE EXCEPTION 'p_account_id не задан' USING ERRCODE = '22023';
  END IF;
  INSERT INTO access.events (app, environment, event, account_id, result, reason)
  SELECT c.app, c.environment, 'logout', x.id, 'ok', NULL
  FROM access.accounts AS x
  WHERE x.id = p_account_id AND access.visible(x, c);
END
$$;
REVOKE ALL ON FUNCTION access.record_logout(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION access.record_logout(uuid) TO chat_stage, chat_demo_a, factory, qa_api;

CREATE FUNCTION access.account_status(p_account_id uuid)
RETURNS TABLE (
  account_id uuid,
  state text,
  access_version integer,
  suspension_seq integer,
  is_test boolean,
  environment text,
  expires_at timestamptz,
  messages_allowed integer
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  c access.applications := access.caller(ARRAY['chat', 'factory', 'qa', 'qa_runner']);
BEGIN
  IF p_account_id IS NULL THEN
    RAISE EXCEPTION 'p_account_id не задан' USING ERRCODE = '22023';
  END IF;
  RETURN QUERY
    SELECT a.id, access.state_of(a), a.access_version, a.suspension_seq, a.kind = 'test',
      a.environment, a.expires_at, a.messages_allowed
    FROM access.accounts AS a
    WHERE a.id = p_account_id AND access.visible(a, c);
END
$$;
REVOKE ALL ON FUNCTION access.account_status(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION access.account_status(uuid) TO chat_stage, chat_demo_a, factory, qa_api, qa_runner;

CREATE FUNCTION access.paid_operations_allowed()
RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  PERFORM access.caller(ARRAY['chat', 'factory', 'qa', 'qa_runner', 'admin']);
  RETURN (SELECT s.paid_allowed FROM access.settings AS s);
END
$$;
REVOKE ALL ON FUNCTION access.paid_operations_allowed() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION access.paid_operations_allowed()
  TO chat_stage, chat_demo_a, factory, qa_api, qa_runner, registry_admin;

CREATE FUNCTION access.admin_create(p_login text, p_display_name text, p_password_hash text)
RETURNS uuid
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_name text := coalesce(p_display_name, p_login);
  v_id uuid;
BEGIN
  PERFORM access.caller(ARRAY['admin']);
  IF p_login IS NULL OR p_login !~ '\A[a-z0-9][a-z0-9._-]{2,31}\Z' OR left(p_login, 5) = 'test-'
    OR char_length(v_name) NOT BETWEEN 1 AND 64
    OR p_password_hash IS NULL
    OR p_password_hash !~ '\A\$scrypt\$ln=14,r=8,p=5\$[A-Za-z0-9+/]{21}[AQgw]\$[A-Za-z0-9+/]{42}[AEIMQUYcgkosw048]\Z'
  THEN
    RAISE EXCEPTION 'неверные аргументы' USING ERRCODE = '22023';
  END IF;
  INSERT INTO access.accounts (login, display_name, kind, password_hash, created_by)
  VALUES (p_login, v_name, 'participant', p_password_hash, 'admin')
  RETURNING id INTO v_id;
  INSERT INTO access.events (app, environment, event, account_id, result, reason)
  VALUES ('admin', NULL, 'create', v_id, 'ok', NULL);
  RETURN v_id;
END
$$;
REVOKE ALL ON FUNCTION access.admin_create(text, text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION access.admin_create(text, text, text) TO registry_admin;

CREATE FUNCTION access.admin_reset(p_login text, p_password_hash text)
RETURNS text
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  a access.accounts;
BEGIN
  PERFORM access.caller(ARRAY['admin']);
  IF p_login IS NULL OR p_password_hash IS NULL
    OR p_password_hash !~ '\A\$scrypt\$ln=14,r=8,p=5\$[A-Za-z0-9+/]{21}[AQgw]\$[A-Za-z0-9+/]{42}[AEIMQUYcgkosw048]\Z'
  THEN
    RAISE EXCEPTION 'неверные аргументы' USING ERRCODE = '22023';
  END IF;
  SELECT * INTO a FROM access.accounts AS x WHERE x.login = p_login AND x.kind = 'participant' FOR UPDATE;
  IF NOT FOUND THEN
    RETURN 'not_found';
  END IF;
  IF a.state = 'revoked' THEN
    RETURN 'invalid_state';
  END IF;
  UPDATE access.accounts AS x
  SET password_hash = p_password_hash, access_version = x.access_version + 1
  WHERE x.id = a.id;
  INSERT INTO access.events (app, environment, event, account_id, result, reason)
  VALUES ('admin', NULL, 'reset', a.id, 'ok', NULL);
  RETURN 'ok';
END
$$;
REVOKE ALL ON FUNCTION access.admin_reset(text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION access.admin_reset(text, text) TO registry_admin;

CREATE FUNCTION access.admin_set_state(p_login text, p_action text)
RETURNS text
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  a access.accounts;
BEGIN
  PERFORM access.caller(ARRAY['admin']);
  IF p_login IS NULL OR p_action IS NULL OR p_action NOT IN ('suspend', 'resume', 'revoke') THEN
    RAISE EXCEPTION 'неверные аргументы' USING ERRCODE = '22023';
  END IF;
  SELECT * INTO a FROM access.accounts AS x WHERE x.login = p_login AND x.kind = 'participant' FOR UPDATE;
  IF NOT FOUND THEN
    RETURN 'not_found';
  END IF;
  IF p_action = 'suspend' AND a.state = 'active' THEN
    UPDATE access.accounts AS x
    SET state = 'suspended', access_version = x.access_version + 1, suspension_seq = x.suspension_seq + 1
    WHERE x.id = a.id;
  ELSIF p_action = 'resume' AND a.state = 'suspended' THEN
    UPDATE access.accounts AS x SET state = 'active' WHERE x.id = a.id;
  ELSIF p_action = 'revoke' AND a.state <> 'revoked' THEN
    UPDATE access.accounts AS x
    SET state = 'revoked', access_version = x.access_version + 1, suspension_seq = x.suspension_seq + 1
    WHERE x.id = a.id;
  ELSE
    RETURN 'invalid_state';
  END IF;
  INSERT INTO access.events (app, environment, event, account_id, result, reason)
  VALUES ('admin', NULL, p_action, a.id, 'ok', NULL);
  RETURN 'ok';
END
$$;
REVOKE ALL ON FUNCTION access.admin_set_state(text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION access.admin_set_state(text, text) TO registry_admin;

CREATE FUNCTION access.admin_list()
RETURNS TABLE (
  login text,
  display_name text,
  state text,
  created_at timestamptz,
  last_login_chat_stage timestamptz,
  last_login_chat_demo_a timestamptz,
  last_login_factory timestamptz,
  last_login_qa timestamptz
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  PERFORM access.caller(ARRAY['admin']);
  RETURN QUERY
    SELECT a.login, a.display_name, a.state, a.created_at,
      max(e.at) FILTER (WHERE e.app = 'chat' AND e.environment = 'stage'),
      max(e.at) FILTER (WHERE e.app = 'chat' AND e.environment = 'demo-a'),
      max(e.at) FILTER (WHERE e.app = 'factory'),
      max(e.at) FILTER (WHERE e.app = 'qa')
    FROM access.accounts AS a
    LEFT JOIN access.events AS e ON e.account_id = a.id AND e.event = 'login'
    WHERE a.kind = 'participant'
    GROUP BY a.id
    ORDER BY a.login COLLATE "C";
END
$$;
REVOKE ALL ON FUNCTION access.admin_list() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION access.admin_list() TO registry_admin;

CREATE FUNCTION access.admin_log(p_login text, p_include_tests boolean, p_limit integer)
RETURNS TABLE (
  id bigint,
  at timestamptz,
  app text,
  environment text,
  event text,
  login text,
  result text,
  reason text
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  PERFORM access.caller(ARRAY['admin']);
  IF p_include_tests IS NULL OR p_limit IS NULL OR p_limit NOT BETWEEN 1 AND 1000 THEN
    RAISE EXCEPTION 'неверные аргументы' USING ERRCODE = '22023';
  END IF;
  RETURN QUERY
    SELECT e.id, e.at, e.app, e.environment, e.event, a.login, e.result, e.reason
    FROM access.events AS e
    LEFT JOIN access.accounts AS a ON a.id = e.account_id
    WHERE (p_login IS NULL OR a.login = p_login)
      AND (p_include_tests OR a.kind IS DISTINCT FROM 'test')
    ORDER BY e.id DESC
    LIMIT p_limit;
END
$$;
REVOKE ALL ON FUNCTION access.admin_log(text, boolean, integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION access.admin_log(text, boolean, integer) TO registry_admin;

CREATE FUNCTION access.admin_set_paid(p_allowed boolean)
RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_current boolean;
BEGIN
  PERFORM access.caller(ARRAY['admin']);
  IF p_allowed IS NULL THEN
    RAISE EXCEPTION 'p_allowed не задан' USING ERRCODE = '22023';
  END IF;
  SELECT s.paid_allowed INTO v_current FROM access.settings AS s FOR UPDATE;
  IF v_current = p_allowed THEN
    RETURN false;
  END IF;
  UPDATE access.settings SET paid_allowed = p_allowed, paid_changed_at = now();
  INSERT INTO access.events (app, environment, event, account_id, result, reason)
  VALUES ('admin', NULL, CASE WHEN p_allowed THEN 'paid_allow' ELSE 'paid_stop' END, NULL, 'ok', NULL);
  RETURN true;
END
$$;
REVOKE ALL ON FUNCTION access.admin_set_paid(boolean) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION access.admin_set_paid(boolean) TO registry_admin;
