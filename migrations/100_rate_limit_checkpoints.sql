-- Operational state only. One bounded set of pseudonymous counters per limiter.
CREATE TABLE IF NOT EXISTS rate_limit_checkpoints (
  scope VARCHAR(64) CHARACTER SET ascii COLLATE ascii_bin PRIMARY KEY,
  counters MEDIUMTEXT NOT NULL
) ENGINE=InnoDB;
