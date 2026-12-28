-- 1. The index's own readings: one row for each 200-block bucket of the newest 1,200,000 blocks,
-- about 6,000 rows. Everything about the index, the daily and weekly cycle, the seasons and the
-- signal tests is computed from this.
WITH b AS (
  SELECT number, UNIX_SECONDS(timestamp) AS ts, CAST(difficulty AS FLOAT64) AS d
  FROM `bigquery-public-data.crypto_ethereum_classic.blocks`
)
SELECT
  DIV(number, 200) AS bucket,
  COUNT(*) AS blocks,
  MIN(ts) AS first_ts,
  MAX(ts) AS last_ts,
  MIN(d) AS min_difficulty,
  MAX(d) AS max_difficulty,
  MAX(IF(MOD(number, 200) = 0, d, NULL)) AS first_difficulty,
  1 / AVG(1 / d) AS harmonic_difficulty
FROM b
WHERE number > (SELECT MAX(number) FROM b) - 1200000
GROUP BY bucket
ORDER BY bucket
