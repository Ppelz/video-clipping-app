-- Like every other table: the app reaches data only through its server-side connection, and
-- row level security keeps the table closed to anyone who reaches the database another way.
ALTER TABLE "clip_renders" ENABLE ROW LEVEL SECURITY;
