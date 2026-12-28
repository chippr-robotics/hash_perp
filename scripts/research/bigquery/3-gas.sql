-- 3. What a keeper's call has to pay: by month over the newest million blocks, the gas price of
-- transactions, the lowest price included in each block, how full blocks are, and the longest run
-- of consecutive non-empty blocks whose lowest price was above 3 and above 10 gwei.
WITH b AS (
  SELECT number, timestamp, gas_used, gas_limit
  FROM `bigquery-public-data.crypto_ethereum_classic.blocks`
),
recent AS (
  SELECT number, FORMAT_TIMESTAMP('%Y-%m', timestamp) AS month, gas_used, gas_limit
  FROM b
  WHERE number > (SELECT MAX(number) FROM b) - 1000000
),
t AS (
  SELECT block_number, gas_price / 1e9 AS gwei
  FROM `bigquery-public-data.crypto_ethereum_classic.transactions`
  WHERE block_number > (SELECT MAX(number) FROM b) - 1000000
),
tx AS (
  SELECT r.month, COUNT(*) AS transactions, APPROX_QUANTILES(t.gwei, 100) AS q
  FROM t JOIN recent AS r ON r.number = t.block_number
  GROUP BY r.month
),
low AS (
  SELECT block_number AS number, MIN(gwei) AS gwei FROM t GROUP BY block_number
),
blk AS (
  SELECT
    r.month, COUNT(*) AS blocks, COUNTIF(l.gwei IS NULL) AS empty_blocks,
    AVG(IF(r.gas_used > 0.5 * r.gas_limit, 1, 0)) AS over_half_full,
    AVG(IF(r.gas_used > 0.9 * r.gas_limit, 1, 0)) AS over_90_full,
    MAX(r.gas_limit) AS gas_limit,
    APPROX_QUANTILES(l.gwei, 100) AS q
  FROM recent AS r LEFT JOIN low AS l ON l.number = r.number
  GROUP BY r.month
),
runs AS (
  SELECT
    month,
    MAX(IF(line = 3, run_length, NULL)) AS over_3,
    MAX(IF(line = 10, run_length, NULL)) AS over_10
  FROM (
    SELECT MIN(month) AS month, line, COUNT(*) AS run_length
    FROM (
      SELECT
        r.month, line, l.gwei > line AS above,
        ROW_NUMBER() OVER (PARTITION BY line ORDER BY r.number)
          - ROW_NUMBER() OVER (PARTITION BY line, l.gwei > line ORDER BY r.number) AS island
      FROM low AS l JOIN recent AS r ON r.number = l.number
      CROSS JOIN UNNEST([3, 10]) AS line
    ) AS x
    WHERE above
    GROUP BY line, island
  ) AS y
  GROUP BY month
)
SELECT
  blk.month, blk.blocks, blk.empty_blocks, tx.transactions,
  tx.q[OFFSET(5)] AS tx_p5, tx.q[OFFSET(25)] AS tx_p25, tx.q[OFFSET(50)] AS tx_p50,
  tx.q[OFFSET(75)] AS tx_p75, tx.q[OFFSET(95)] AS tx_p95, tx.q[OFFSET(99)] AS tx_p99,
  blk.q[OFFSET(5)] AS low_p5, blk.q[OFFSET(25)] AS low_p25, blk.q[OFFSET(50)] AS low_p50,
  blk.q[OFFSET(75)] AS low_p75, blk.q[OFFSET(95)] AS low_p95, blk.q[OFFSET(99)] AS low_p99,
  blk.over_half_full, blk.over_90_full, blk.gas_limit,
  runs.over_3 AS run_over_3_gwei, runs.over_10 AS run_over_10_gwei
FROM blk
LEFT JOIN tx ON tx.month = blk.month
LEFT JOIN runs ON runs.month = blk.month
ORDER BY blk.month
