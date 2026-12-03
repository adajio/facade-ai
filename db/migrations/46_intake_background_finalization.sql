ALTER TABLE intake_uploads
  ADD COLUMN finalize_actor_id uuid REFERENCES users(id),
  ADD COLUMN finalize_after timestamptz,
  ADD COLUMN finalize_error text;

CREATE INDEX intake_uploads_finalize ON intake_uploads (finalize_after, id)
  WHERE state = 'uploading' AND finalize_after IS NOT NULL;
