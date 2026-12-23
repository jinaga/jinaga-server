\set k random(1, 2000000000)
SELECT public.jinaga_feed_log_append_static('public', ARRAY[1], ('[{"instance_id":1,"ordinal":0,"hashes":["p' || :k || '","t' || :client_id || '"],"fact_bookmark":[5,4]}]')::jsonb);
