-- Goals become low/high ranges per nutrient (goals_json), calculated from a body/training profile (profile_json) and then hand-adjustable.
-- goals_json: {"calories": {"min": 2500, "max": 2750}, "calcium_mg": {"min": 1000, "max": 2500}, ...}; either bound may be null.
-- profile_json: {"weight_kg", "height_cm", "age", "sex", "training_hours_week", "target_weight_kg"}.
ALTER TABLE users ADD COLUMN profile_json TEXT;
ALTER TABLE users ADD COLUMN goals_json TEXT;

-- Old single goals become the low end of each range.
UPDATE users SET goals_json = json_object(
  'calories',      json_object('min', calorie_goal,       'max', NULL),
  'protein_g',     json_object('min', protein_goal_g,     'max', NULL),
  'carbs_g',       json_object('min', carbs_goal_g,       'max', NULL),
  'fat_g',         json_object('min', fat_goal_g,         'max', NULL),
  'fiber_g',       json_object('min', fiber_goal_g,       'max', NULL),
  'calcium_mg',    json_object('min', calcium_goal_mg,    'max', NULL),
  'vitamin_k_mcg', json_object('min', vitamin_k_goal_mcg, 'max', NULL))
WHERE COALESCE(calorie_goal, protein_goal_g, carbs_goal_g, fat_goal_g, fiber_goal_g, calcium_goal_mg, vitamin_k_goal_mcg) IS NOT NULL;

ALTER TABLE users DROP COLUMN calorie_goal;
ALTER TABLE users DROP COLUMN protein_goal_g;
ALTER TABLE users DROP COLUMN carbs_goal_g;
ALTER TABLE users DROP COLUMN fat_goal_g;
ALTER TABLE users DROP COLUMN fiber_goal_g;
ALTER TABLE users DROP COLUMN calcium_goal_mg;
ALTER TABLE users DROP COLUMN vitamin_k_goal_mcg;
