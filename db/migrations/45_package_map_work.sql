CREATE TABLE harness_package_map_work (
  version_id uuid PRIMARY KEY REFERENCES intake_reader_jobs(version_id) ON DELETE CASCADE,
  run_at timestamptz NOT NULL,
  stamp uuid NOT NULL DEFAULT gen_random_uuid()
);
CREATE INDEX harness_package_map_work_ready ON harness_package_map_work (run_at, version_id);

CREATE TABLE harness_package_map_profile (
  singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
  fingerprint text NOT NULL
);

CREATE FUNCTION enqueue_harness_package_map(target_version uuid, requested_at timestamptz)
RETURNS void LANGUAGE plpgsql AS $$
BEGIN
  INSERT INTO harness_package_map_work (version_id, run_at)
    SELECT j.version_id, coalesce(r.retry_at, requested_at)
    FROM intake_reader_jobs j
    JOIN projects p ON p.id = j.project_id
    LEFT JOIN harness_package_map_retries r ON r.version_id = j.version_id
    WHERE j.version_id = target_version AND
      (p.intake_mode OR EXISTS (SELECT 1 FROM harness_package_projects h WHERE h.project_id = p.id))
  ON CONFLICT (version_id) DO UPDATE SET run_at = EXCLUDED.run_at, stamp = EXCLUDED.stamp;
  IF FOUND THEN
    PERFORM pg_notify('facade_package_map_work', '');
  END IF;
END
$$;

CREATE FUNCTION signal_harness_package_map() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_TABLE_NAME = 'intake_occurrences' THEN
    IF TG_OP = 'UPDATE' AND (OLD.state, OLD.version_id, OLD.relative_path)
      IS NOT DISTINCT FROM (NEW.state, NEW.version_id, NEW.relative_path) THEN
      RETURN NULL;
    END IF;
    IF TG_OP <> 'INSERT' AND OLD.state = 'accepted' THEN
      IF TG_OP = 'DELETE' THEN
        PERFORM enqueue_harness_package_map(OLD.version_id, statement_timestamp());
        RETURN OLD;
      END IF;
      IF NEW.state <> 'accepted' OR NEW.version_id IS DISTINCT FROM OLD.version_id THEN
        PERFORM enqueue_harness_package_map(OLD.version_id, statement_timestamp());
      END IF;
    END IF;
    IF TG_OP <> 'DELETE' AND NEW.state = 'accepted' THEN
      PERFORM enqueue_harness_package_map(NEW.version_id, statement_timestamp());
    END IF;
  ELSE
    PERFORM enqueue_harness_package_map(NEW.version_id, statement_timestamp());
  END IF;
  RETURN NULL;
END
$$;

CREATE TRIGGER package_map_on_intake_job AFTER INSERT ON intake_reader_jobs
  FOR EACH ROW EXECUTE FUNCTION signal_harness_package_map();
CREATE TRIGGER package_map_on_occurrence AFTER INSERT OR DELETE OR UPDATE OF state, version_id, relative_path ON intake_occurrences
  FOR EACH ROW EXECUTE FUNCTION signal_harness_package_map();
CREATE TRIGGER package_map_on_retry AFTER INSERT OR UPDATE OF retry_at ON harness_package_map_retries
  FOR EACH ROW EXECUTE FUNCTION signal_harness_package_map();

CREATE FUNCTION signal_harness_package_project() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  target_project uuid;
BEGIN
  IF TG_TABLE_NAME = 'projects' THEN
    target_project := NEW.id;
  ELSE
    target_project := NEW.project_id;
  END IF;
  INSERT INTO harness_package_map_work (version_id, run_at)
    SELECT j.version_id, coalesce(r.retry_at, statement_timestamp())
    FROM intake_reader_jobs j
    LEFT JOIN harness_package_map_retries r ON r.version_id = j.version_id
    WHERE j.project_id = target_project
  ON CONFLICT (version_id) DO NOTHING;
  IF FOUND THEN
    PERFORM pg_notify('facade_package_map_work', '');
  END IF;
  RETURN NULL;
END
$$;

CREATE TRIGGER package_map_on_project_activation AFTER UPDATE OF intake_mode ON projects
  FOR EACH ROW WHEN (NEW.intake_mode AND NOT OLD.intake_mode) EXECUTE FUNCTION signal_harness_package_project();
CREATE TRIGGER package_map_on_harness_activation AFTER INSERT ON harness_package_projects
  FOR EACH ROW EXECUTE FUNCTION signal_harness_package_project();
