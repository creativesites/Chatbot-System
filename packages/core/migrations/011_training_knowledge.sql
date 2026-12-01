-- 011: Dashboard training data that takes effect immediately.
-- Safe to run more than once. The dashboard also creates these on first use
-- (src/lib/trainingStore.js), so a deploy does not depend on running this by hand.

-- Documents uploaded on the dashboard's Training > Documents page.
CREATE TABLE IF NOT EXISTS training_data (
    id SERIAL PRIMARY KEY,
    title VARCHAR(500) NOT NULL,
    source_type VARCHAR(50),
    original_filename VARCHAR(500),
    mime_type VARCHAR(255),
    file_url TEXT,
    raw_text TEXT,
    extracted_text TEXT NOT NULL,
    is_active BOOLEAN DEFAULT TRUE,
    created_by VARCHAR(255),
    created_at TIMESTAMPTZ DEFAULT NOW(),
    updated_at TIMESTAMPTZ DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_training_data_fts
    ON training_data USING GIN (to_tsvector('english', coalesce(title,'') || ' ' || coalesce(extracted_text,'')));

-- The dashboard writes these on every FAQ save; the live table lacked them.
ALTER TABLE faqs ADD COLUMN IF NOT EXISTS created_at TIMESTAMPTZ DEFAULT NOW();
ALTER TABLE faqs ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ DEFAULT NOW();
CREATE INDEX IF NOT EXISTS idx_faqs_fts
    ON faqs USING GIN (to_tsvector('english', coalesce(question,'') || ' ' || coalesce(answer,'')));

-- Shared change counter: the dashboard bumps it on every save; every chatbot
-- instance reloads its in-memory caches when it moves.
CREATE TABLE IF NOT EXISTS mya_config_version (
    id INTEGER PRIMARY KEY DEFAULT 1 CHECK (id = 1),
    version BIGINT NOT NULL DEFAULT 1,
    updated_at TIMESTAMPTZ DEFAULT NOW(),
    updated_by VARCHAR(255),
    source VARCHAR(100)
);
INSERT INTO mya_config_version (id, version) VALUES (1, 1) ON CONFLICT (id) DO NOTHING;

-- Who changed what, for every training edit made on the dashboard.
CREATE TABLE IF NOT EXISTS training_audit_log (
    id SERIAL PRIMARY KEY,
    entity VARCHAR(50) NOT NULL,
    entity_id VARCHAR(100),
    action VARCHAR(20) NOT NULL,
    actor_id VARCHAR(255),
    actor_email VARCHAR(255),
    before_data JSONB,
    after_data JSONB,
    created_at TIMESTAMPTZ DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_training_audit_created ON training_audit_log (created_at DESC);
