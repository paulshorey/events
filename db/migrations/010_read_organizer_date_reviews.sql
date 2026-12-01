-- Match the existing private research reporting role on databases that have it.
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'agent_readonly') THEN
    GRANT SELECT ON organizer_date_reviews TO agent_readonly;
  END IF;
END $$;
