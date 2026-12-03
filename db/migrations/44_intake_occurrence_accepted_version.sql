-- Package-map preparation looks up an accepted occurrence by project and document version.
SET LOCAL lock_timeout = '1s';

CREATE INDEX IF NOT EXISTS intake_occurrences_accepted_version
  ON intake_occurrences (project_id, version_id)
  WHERE state = 'accepted';
