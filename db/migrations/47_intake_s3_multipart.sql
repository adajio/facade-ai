ALTER TABLE intake_uploads
  ADD COLUMN s3_multipart boolean NOT NULL DEFAULT false,
  ADD COLUMN s3_upload_id text,
  ADD CONSTRAINT intake_s3_session_requires_multipart CHECK (s3_multipart OR s3_upload_id IS NULL);

ALTER TABLE intake_parts ADD COLUMN s3_etag text;
