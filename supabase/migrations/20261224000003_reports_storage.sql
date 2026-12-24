-- Private storage for generated MovyQ PDF reports.
-- Edge Functions use the service role and enforce ownership in generated_reports queries.
INSERT INTO storage.buckets (id, name, public)
VALUES ('movyq-reports', 'movyq-reports', false)
ON CONFLICT (id) DO UPDATE SET public = false;
