-- These queries read a BigQuery copy of ETC in the public blockchain-etl schema. Google's own copy,
-- named below, stops on 22 November 2020: replace `bigquery-public-data` with the project of a
-- current copy to measure the chain as it is. What they found is in docs/security.md.
--
-- 0. Is the dataset current, complete and true to the chain? Run this first.
-- rule_breaks counts blocks whose difficulty is not what ETC's rule gives from the parent,
-- over the newest million blocks. It should be 0.
WITH b AS (
  SELECT number, timestamp, difficulty, sha3_uncles
  FROM `bigquery-public-data.crypto_ethereum_classic.blocks`
),
s AS (
  SELECT
    number, difficulty,
    number - LAG(number) OVER w AS step,
    UNIX_SECONDS(timestamp) - LAG(UNIX_SECONDS(timestamp)) OVER w AS dt,
    LAG(difficulty) OVER w AS pd,
    LAG(sha3_uncles) OVER w != '0x1dcc4de8dec75d7aab85b567b6ccd41ad312451b948a7413f0a142fd40d49347' AS parent_uncles
  FROM b
  WHERE number > (SELECT MAX(number) FROM b) - 1000000
  WINDOW w AS (ORDER BY number)
)
SELECT
  (SELECT MAX(number) FROM b) AS head_block,
  (SELECT MAX(timestamp) FROM b) AS head_time,
  (SELECT COUNT(*) FROM b) AS all_rows,
  (SELECT COUNT(DISTINCT number) FROM b) AS all_blocks,
  COUNT(*) AS sample_rows,
  COUNTIF(step > 1) AS sample_gaps,
  COUNTIF(step = 0) AS sample_duplicates,
  COUNTIF(step = 1) AS checked,
  COUNTIF(step = 1 AND difficulty != pd + DIV(pd, 2048) * GREATEST(IF(parent_uncles, 2, 1) - DIV(dt, 9), -99)) AS rule_breaks
FROM s
