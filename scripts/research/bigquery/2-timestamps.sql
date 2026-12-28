-- 2. Who stamps blocks by a rule: counts by month, producer and seconds since the parent, over
-- the newest million blocks. Producers are lettered by share, not named. dt = 61 means over 60.
WITH b AS (
  SELECT number, UNIX_SECONDS(timestamp) AS ts, miner, sha3_uncles
  FROM `bigquery-public-data.crypto_ethereum_classic.blocks`
),
s AS (
  SELECT
    miner, ts,
    number - LAG(number) OVER w AS step,
    ts - LAG(ts) OVER w AS dt,
    LAG(sha3_uncles) OVER w != '0x1dcc4de8dec75d7aab85b567b6ccd41ad312451b948a7413f0a142fd40d49347' AS parent_uncles
  FROM b
  WHERE number > (SELECT MAX(number) FROM b) - 1000000
  WINDOW w AS (ORDER BY number)
),
r AS (
  SELECT miner, ROW_NUMBER() OVER (ORDER BY COUNT(*) DESC, miner) AS place
  FROM s
  GROUP BY miner
)
SELECT
  FORMAT_TIMESTAMP('%Y-%m', TIMESTAMP_SECONDS(s.ts)) AS month,
  IF(r.place <= 10, SUBSTR('ABCDEFGHIJ', r.place, 1), 'other') AS producer,
  LEAST(s.dt, 61) AS dt,
  s.parent_uncles,
  COUNT(*) AS blocks,
  SUM(s.dt) AS seconds,
  SUM(DIV(s.dt, 9)) AS nines
FROM s
JOIN r ON r.miner = s.miner
WHERE s.step = 1
GROUP BY month, producer, dt, parent_uncles
ORDER BY month, producer, dt, parent_uncles
