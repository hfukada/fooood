-- Bone-related nutrients per meal, and goals for them. Existing meals stay NULL until backfilled (scripts/backfill-nutrients.ts).
ALTER TABLE meals ADD COLUMN calcium_mg REAL;
ALTER TABLE meals ADD COLUMN vitamin_k_mcg REAL;
ALTER TABLE users ADD COLUMN fiber_goal_g REAL;
ALTER TABLE users ADD COLUMN calcium_goal_mg REAL;
ALTER TABLE users ADD COLUMN vitamin_k_goal_mcg REAL;
