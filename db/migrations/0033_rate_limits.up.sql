SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';

-- status-page#69: admin and subscribe rate limits shared by every web pod.
-- rate-limiter-flexible (RateLimiterPostgres, tableCreated: true) owns the
-- rows: key is "<limit>:<address>", points the requests counted in the
-- current window, expire its end in epoch milliseconds. The service's
-- rate-limits-prune job deletes ended windows in batches by this index.
CREATE TABLE rate_limits (
    key    text PRIMARY KEY CHECK (length(key) <= 255),
    points integer NOT NULL DEFAULT 0,
    expire bigint
);
-- squawk-ignore require-concurrent-index-creation -- the table is created empty in this same transaction
CREATE INDEX rate_limits_expire ON rate_limits (expire);
