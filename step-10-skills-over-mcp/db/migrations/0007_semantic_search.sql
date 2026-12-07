CREATE EXTENSION IF NOT EXISTS vector;

CREATE TABLE policy_documents (
  org_id text NOT NULL,
  document_id text NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, document_id)
);

-- One row per rule. 1,024 numbers is what the bge-m3 model returns.
CREATE TABLE policy_passages (
  org_id text NOT NULL,
  document_id text NOT NULL,
  line integer NOT NULL,
  content text NOT NULL,
  embedding vector(1024) NOT NULL,
  PRIMARY KEY (org_id, document_id, line),
  FOREIGN KEY (org_id, document_id) REFERENCES policy_documents ON DELETE CASCADE
);

GRANT SELECT, INSERT, UPDATE, DELETE ON policy_documents, policy_passages TO stockroom_app;

DO $$ DECLARE business_table regclass; BEGIN
  FOREACH business_table IN ARRAY '{policy_documents, policy_passages}'::regclass[] LOOP
    EXECUTE format('ALTER TABLE %s ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY', business_table);
    EXECUTE format($policy$CREATE POLICY tenant ON %s
      USING (org_id = current_setting('app.tenant_id', true))
      WITH CHECK (org_id = current_setting('app.tenant_id', true))$policy$, business_table);
    EXECUTE format('REVOKE TRUNCATE ON %s FROM PUBLIC, CURRENT_USER, stockroom_app', business_table);
  END LOOP;
END $$;

-- Finds near neighbours without comparing every row. It starts to matter at tens of thousands of passages.
CREATE INDEX ON policy_passages USING hnsw (embedding vector_cosine_ops);

ALTER TABLE products ADD COLUMN description text, ADD COLUMN description_embedding vector(1024);

-- This migration writes to every company's products, so the owner steps outside the policy until it ends.
ALTER TABLE products NO FORCE ROW LEVEL SECURITY;
UPDATE products SET description = sample.description FROM (VALUES
  ('Basmati rice 5 kg', 'Long, fragrant white grains for pilaf and biryani, in a family-size bag.'),
  ('Wheat flour 10 kg', 'Finely milled flour for baking bread, flatbread and pastry.'),
  ('Sunflower oil 1 L', 'A light, neutral liquid for deep frying and everyday cooking.'),
  ('Olive oil 500 ml', 'A fruity, cold-pressed dressing for salads and dipping bread.'),
  ('Red lentils 1 kg', 'Split pulses that cook quickly into a soft, protein-rich soup.'),
  ('Chickpeas 1 kg', 'Firm dried beans for hummus, curries and roasted snacks.'),
  ('Black tea 250 g', 'Strong leaves for a hot cup in the morning, with or without milk.'),
  ('Mango juice 1 L', 'A sweet chilled fruit drink that children like.'),
  ('Sea salt 800 g', 'Coarse crystals that bring out the taste of any dish and preserve food.'),
  ('Chilli powder 200 g', 'Ground red peppers that make a dish hot and spicy.'),
  ('Saffron 1 g', 'Rare threads that colour festive rice and desserts golden yellow.')
) AS sample (name, description) WHERE products.name = sample.name;
ALTER TABLE products FORCE ROW LEVEL SECURITY;
