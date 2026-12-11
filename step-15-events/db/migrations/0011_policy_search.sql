-- 0011: search by meaning (book chapter 19, pgvector on Neon).
--
-- Three new things, all inside the same database and under the same row-level
-- security as every other business table (no separate vector database):
--   1. policy_documents + policy_passages: a company's sales rules, one passage
--      per numbered rule, each with an embedding (a list of 1,024 numbers that
--      stands for the passage's meaning, made by bge-m3 on Workers AI).
--   2. products.sku, products.description and products.description_embedding,
--      so "the 5 kg sella rice" or a product code can find a product.
--   3. Rights and policies for app_connector (the role the Worker uses).
--
-- The embeddings are written by scripts/embed.ts and by the add_policy_document
-- tool, never by this file: a migration has no network access to Workers AI.

CREATE EXTENSION IF NOT EXISTS vector;

-- A generated column may only use IMMUTABLE functions, and convert_to() is
-- only STABLE (it depends on the encoding settings). Our text is always UTF-8,
-- so we wrap the two steps in one function that promises it never changes.
CREATE FUNCTION text_sha256(t text) RETURNS bytea
  LANGUAGE sql IMMUTABLE PARALLEL SAFE STRICT
  RETURN sha256(convert_to(t, 'UTF8'));
-- 0006 withholds EXECUTE on new functions, and the connector runs this one
-- whenever it inserts a passage.
GRANT EXECUTE ON FUNCTION text_sha256(text) TO app_connector;

-- ---------------------------------------------------------------------------
-- 1. Policies
-- ---------------------------------------------------------------------------

CREATE TABLE policy_documents (
  org_id      text        NOT NULL CHECK (org_id <> ''),
  -- A short slug the company chooses, e.g. 'discounts'. Cited in answers.
  document_id text        NOT NULL CHECK (document_id ~ '^[a-z0-9][a-z0-9-]{1,48}$'),
  title       text        NOT NULL CHECK (btrim(title) <> ''),
  -- Goes up by one every time the document is replaced.
  version     int         NOT NULL DEFAULT 1 CHECK (version >= 1),
  updated_by  text,
  updated_at  timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, document_id)
);

CREATE TABLE policy_passages (
  org_id          text    NOT NULL,
  document_id     text    NOT NULL,
  -- The rule's own number in the document ("3." -> 3), so a citation like
  -- "Discounts, line 3" points at a line a person can find.
  line            int     NOT NULL CHECK (line >= 1),
  content         text    NOT NULL CHECK (btrim(content) <> '' AND length(content) <= 2000),
  -- A fingerprint of the text, kept by the database itself (GENERATED), so it
  -- can never disagree with `content`.
  content_sha256  bytea   GENERATED ALWAYS AS (text_sha256(content)) STORED,
  -- bge-m3 gives 1,024 numbers. vector(1024) makes Postgres refuse any other length.
  embedding       vector(1024) NOT NULL,
  -- Which model made the vector. Vectors from two models can't be compared.
  embedding_model text    NOT NULL CHECK (embedding_model <> ''),
  -- The fingerprint of the text that was embedded. The CHECK below stops a
  -- row whose text was edited without embedding it again (a stale embedding).
  embedded_sha256 bytea   NOT NULL,
  PRIMARY KEY (org_id, document_id, line),
  -- org_id is part of the key, so a passage can only belong to a document of
  -- the SAME company.
  FOREIGN KEY (org_id, document_id) REFERENCES policy_documents (org_id, document_id) ON DELETE CASCADE,
  CONSTRAINT passage_embedding_is_current CHECK (embedded_sha256 = content_sha256)
);
COMMENT ON TABLE policy_passages IS 'One numbered rule of a company policy document, with its bge-m3 embedding.';
COMMENT ON COLUMN policy_passages.embedding IS 'bge-m3, 1024 dimensions. Compare with <=> (cosine distance).';

-- ---------------------------------------------------------------------------
-- 2. Products: product code, a plain description, and its embedding
-- ---------------------------------------------------------------------------

ALTER TABLE products
  ADD COLUMN sku                   text,
  ADD COLUMN description           text,
  ADD COLUMN description_embedding vector(1024),
  ADD COLUMN description_model     text,
  -- An embedding and the model that made it always come together.
  ADD CONSTRAINT product_embedding_has_model CHECK ((description_embedding IS NULL) = (description_model IS NULL));
-- Product codes are unique inside one company (NULL = no code yet).
CREATE UNIQUE INDEX products_sku_per_company ON products (org_id, sku) WHERE sku IS NOT NULL;

-- One plain sentence per sample product, and its code. Matched by name with
-- spaces and case ignored (the same rule as migration 0005), for EVERY company,
-- so companies already copied from the demo data get them too.
WITH info (name, sku, description) AS (VALUES
  ('Basmati Rice 5kg',          'RICE-BAS-5KG',  'Long-grain aromatic basmati rice in a 5 kg bag, used for biryani and pulao.'),
  ('Sella Rice 5kg',            'RICE-SEL-5KG',  'Parboiled sella rice in a 5 kg bag that stays firm and separate when cooked.'),
  ('Chakki Atta 10kg',          'FLOUR-ATT-10KG','Stone-ground whole wheat flour in a 10 kg bag for making roti and chapati.'),
  ('Cooking Oil 5L',            'OIL-COOK-5L',   'Refined vegetable cooking oil in a 5 litre bottle for everyday frying and cooking.'),
  ('Canola Oil 1L',             'OIL-CANO-1L',   'Light canola oil in a 1 litre bottle, low in saturated fat.'),
  ('Banaspati Ghee 1kg',        'GHEE-BAN-1KG',  'Vegetable ghee in a 1 kg pack for frying and sweets.'),
  ('Black Tea 950g',            'TEA-BLK-950G',  'Strong loose black tea leaves in a 950 g pack for making milk tea.'),
  ('Green Tea 25 bags',         'TEA-GRN-25',    'Twenty-five green tea bags with a light taste and no milk needed.'),
  ('Mango Juice 1L',            'JUICE-MNG-1L',  'Sweet mango fruit drink in a 1 litre carton.'),
  ('Red Chilli Powder 200g',    'SPICE-CHL-200G','Hot ground red chilli powder in a 200 g pack.'),
  ('Turmeric Powder 200g',      'SPICE-TUR-200G','Yellow ground turmeric powder in a 200 g pack for curries.'),
  ('Garam Masala 100g',         'SPICE-GAR-100G','A 100 g pack of mixed ground whole spices for finishing curries.'),
  ('Nimko Mix 400g',            'SNACK-NIM-400G','A 400 g bag of crunchy salty snack mix with lentils and peanuts.'),
  ('Salted Crisps 70g',         'SNACK-CRS-70G', 'A 70 g bag of thin salted potato crisps.'),
  ('Chocolate Biscuits 6-pack', 'SNACK-BIS-6PK', 'A pack of six chocolate-coated biscuits.'),
  ('Dishwash Bar 3-pack',       'HOME-DSH-3PK',  'Three bars of dishwashing soap for scrubbing pots and plates.'),
  ('Laundry Powder 1kg',        'HOME-LND-1KG',  'A 1 kg box of washing powder for cleaning clothes.')
)
UPDATE products AS p
SET sku = i.sku, description = i.description
FROM info AS i
WHERE lower(regexp_replace(p.name, '\s', '', 'g')) = lower(regexp_replace(i.name, '\s', '', 'g'));

-- ---------------------------------------------------------------------------
-- 3. Row-level security (same pattern as 0007) and the connector's rights
-- ---------------------------------------------------------------------------

ALTER TABLE policy_documents ENABLE ROW LEVEL SECURITY;
ALTER TABLE policy_documents FORCE  ROW LEVEL SECURITY;
CREATE POLICY policy_documents_one_company ON policy_documents FOR ALL TO app_connector
  USING      (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

ALTER TABLE policy_passages ENABLE ROW LEVEL SECURITY;
ALTER TABLE policy_passages FORCE  ROW LEVEL SECURITY;
CREATE POLICY policy_passages_one_company ON policy_passages FOR ALL TO app_connector
  USING      (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

-- add_policy_document replaces a document in one transaction: it raises the
-- version (UPDATE or first INSERT), deletes the old passages, inserts the new
-- ones. Nothing else writes these tables through the Worker.
GRANT SELECT, INSERT, UPDATE, DELETE ON policy_documents, policy_passages TO app_connector;
-- Row-level security does not stop TRUNCATE, so nobody gets it (see 0006).
REVOKE TRUNCATE ON policy_documents, policy_passages FROM PUBLIC, CURRENT_USER;

-- products is still read-only for the connector: embeddings of products are
-- written by the owner, from scripts/embed.ts.

-- 0006 made functions created later NOT callable by PUBLIC. pgvector's
-- operators are functions created by CREATE EXTENSION above, so app_connector
-- can't use `<=>` until it is granted exactly the one it needs. (The SQL test
-- test/sql/vector.test.ts proves the connector can search and nothing more.)
GRANT EXECUTE ON FUNCTION cosine_distance(vector, vector) TO app_connector;
