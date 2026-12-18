CREATE FUNCTION access.create_test_user(p_environment text, p_messages_allowed integer, p_password_hash text)
RETURNS TABLE (account_id uuid, login text, expires_at timestamptz)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  PERFORM access.caller(ARRAY['qa_runner']);
  IF p_environment IS NULL OR p_environment NOT IN ('stage', 'demo-a')
    OR p_messages_allowed IS NULL OR p_messages_allowed NOT IN (0, 1)
    OR p_password_hash IS NULL
    OR p_password_hash !~ '\A\$scrypt\$ln=14,r=8,p=5\$[A-Za-z0-9+/]{21}[AQgw]\$[A-Za-z0-9+/]{42}[AEIMQUYcgkosw048]\Z'
  THEN
    RAISE EXCEPTION 'неверные аргументы' USING ERRCODE = '22023';
  END IF;
  login := 'test-' || left(replace(gen_random_uuid()::text, '-', ''), 16);
  expires_at := now() + interval '30 minutes';
  INSERT INTO access.accounts (login, display_name, kind, password_hash, environment, expires_at, messages_allowed, created_by)
  VALUES (login, login, 'test', p_password_hash, p_environment, expires_at, p_messages_allowed, 'qa_runner')
  RETURNING id INTO account_id;
  INSERT INTO access.events (app, environment, event, account_id, result)
  VALUES ('qa_runner', p_environment, 'create', account_id, 'ok');
  RETURN NEXT;
END
$$;
REVOKE ALL ON FUNCTION access.create_test_user(text, integer, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION access.create_test_user(text, integer, text) TO qa_runner;

CREATE FUNCTION access.revoke_test_user(p_account_id uuid)
RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_environment text;
BEGIN
  PERFORM access.caller(ARRAY['qa_runner']);
  IF p_account_id IS NULL THEN
    RAISE EXCEPTION 'p_account_id не задан' USING ERRCODE = '22023';
  END IF;
  UPDATE access.accounts
  SET state = 'revoked', access_version = access_version + 1, suspension_seq = suspension_seq + 1
  WHERE id = p_account_id AND kind = 'test' AND state = 'active'
  RETURNING environment INTO v_environment;
  IF NOT FOUND THEN
    RETURN false;
  END IF;
  INSERT INTO access.events (app, environment, event, account_id, result)
  VALUES ('qa_runner', v_environment, 'revoke', p_account_id, 'ok');
  RETURN true;
END
$$;
REVOKE ALL ON FUNCTION access.revoke_test_user(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION access.revoke_test_user(uuid) TO qa_runner;
