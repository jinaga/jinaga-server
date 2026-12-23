    RETURN QUERY
    WITH lk AS MATERIALIZED (
        SELECT i.instance_id FROM feed_log_instance i
        WHERE (($2 IS NULL OR i.instance_id = ANY($2))
            AND ($3 IS NULL OR i.fact_types && $3)
            AND i.state <> 'evicted')
            OR i.instance_id = ANY($4)
        ORDER BY i.instance_id FOR UPDATE),
    live AS (
        SELECT i.instance_id, i.specification FROM feed_log_instance i
        WHERE i.instance_id IN (SELECT lk.instance_id FROM lk) AND i.state <> 'evicted'),
    marked AS (
        UPDATE feed_log_instance i SET state = 'evicted'
        FROM live WHERE i.instance_id = live.instance_id),
    dropped AS (
        DELETE FROM feed_log_tuple t WHERE t.instance_id IN (SELECT lk.instance_id FROM lk))
    SELECT live.instance_id, live.specification FROM live;
