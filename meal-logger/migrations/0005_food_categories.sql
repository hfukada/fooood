-- Known food categories. Claude must pick one of these slugs for every item it estimates (items_json[].category).
-- Change the list here (or with SQL); estimates pick up the current rows. Items keep the slug they were saved with.
-- Items in items_json also gain: food (generic name, e.g. 'ice cream'), fiber_g, calcium_mg, vitamin_k_mcg.
-- Meals logged before this have none of those until backfilled (scripts/backfill-items.ts).
CREATE TABLE IF NOT EXISTS food_categories (
  slug TEXT PRIMARY KEY,
  label TEXT NOT NULL,
  sort INTEGER NOT NULL
);

INSERT INTO food_categories (slug, label, sort) VALUES
  ('meat', 'Meat', 10),
  ('poultry', 'Poultry', 20),
  ('fish_seafood', 'Fish & seafood', 30),
  ('eggs', 'Eggs', 40),
  ('soy', 'Tofu & soy', 50),
  ('milk', 'Milk', 60),
  ('yogurt', 'Yogurt', 70),
  ('cheese', 'Cheese', 80),
  ('grains', 'Rice, grains & noodles', 90),
  ('bread', 'Bread', 100),
  ('vegetables', 'Vegetables', 110),
  ('leafy_greens', 'Leafy greens', 120),
  ('fruit', 'Fruit', 130),
  ('legumes', 'Beans & legumes', 140),
  ('nuts_seeds', 'Nuts & seeds', 150),
  ('mixed_dishes', 'Mixed dishes', 160),
  ('dessert', 'Desserts & sweets', 170),
  ('snacks', 'Snacks', 180),
  ('drinks', 'Drinks', 190),
  ('sports_nutrition', 'Sports nutrition', 200),
  ('sauces_oils', 'Sauces & oils', 210),
  ('other', 'Other', 220);
