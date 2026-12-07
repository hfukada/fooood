-- Poultry is folded into meat: existing items move to 'meat', and estimates can no longer pick 'poultry'.
-- items_json is written by JSON.stringify (no spaces), so a text replace of the exact key/value pair is safe.
UPDATE meals SET items_json = replace(items_json, '"category":"poultry"', '"category":"meat"')
  WHERE items_json LIKE '%"category":"poultry"%';
DELETE FROM food_categories WHERE slug = 'poultry';
UPDATE food_categories SET label = 'Meat & poultry' WHERE slug = 'meat';
