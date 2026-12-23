import subprocess, sys, json
FN = open('/tmp/claude-0/s/920025926980/scratchpad/feedlog-fns2.sql').read()
PSQL = ['runuser','-u','postgres','--','/usr/lib/postgresql/16/bin/psql','-h','/var/lib/postgresql/loadtest','-X','-q','-v','ON_ERROR_STOP=1','-d','integrationtest']
TESTDIR = '/home/user/jinaga-server/integration-test/jinaga-test'
OUT = '/tmp/claude-0/s/920025926980/scratchpad/mut'

def fn_block(name):
    start = FN.index('CREATE OR REPLACE FUNCTION public.%s(' % name)
    end = FN.index('$function$;', start) + len('$function$;')
    return FN[start:end]

def apply(sql):
    p = subprocess.run(PSQL, input=sql, text=True, capture_output=True)
    if p.returncode != 0:
        raise SystemExit(p.stderr)

LOCK = "        ORDER BY i.instance_id FOR UPDATE) AS l;"
LIVE = "        WHERE i.instance_id = ANY($2) AND i.state <> 'evicted'\n"
A_LOCK = """    SELECT coalesce(array_agg(l.instance_id), '{}') INTO locked FROM (
        SELECT i.instance_id FROM feed_log_instance i
        WHERE i.instance_id = ANY($2) AND i.state <> 'evicted'
        ORDER BY i.instance_id FOR UPDATE) AS l;
    WITH x AS (
"""
A_ONE = """    WITH lk AS MATERIALIZED (SELECT i.instance_id FROM feed_log_instance i
        WHERE i.instance_id = ANY($2) AND i.state <> 'evicted' ORDER BY i.instance_id FOR UPDATE),
    x AS (
"""
E_LOCK_START = "    SELECT coalesce(array_agg(l.instance_id), '{}') INTO locked FROM ("
E_ONE = open(OUT + '/mut_e2.sql').read()

mutations = [
 ('append: no FOR UPDATE', 'jinaga_feed_log_append', LOCK, "        ORDER BY i.instance_id) AS l;"),
 ('append: lock not in instance_id order', 'jinaga_feed_log_append', LOCK, "        FOR UPDATE) AS l;"),
 ("append: no state <> 'evicted'", 'jinaga_feed_log_append', LIVE, "        WHERE i.instance_id = ANY($2)\n"),
 ('append: writes instances it did not lock', 'jinaga_feed_log_append', "        WHERE r.instance_id = ANY(locked)\n", ""),
 ('append: no DISTINCT ON', 'jinaga_feed_log_append', "SELECT DISTINCT ON (r.instance_id, r.hashes) r.instance_id", "SELECT r.instance_id"),
 ('append: no NOT EXISTS', 'jinaga_feed_log_append', "        WHERE NOT EXISTS (SELECT 1 FROM feed_log_tuple t\n            WHERE t.instance_id = x.instance_id AND t.hashes = x.hashes AND t.position IS NOT NULL)),", "        ),"),
 ('append: tombstone rule -> DO NOTHING', 'jinaga_feed_log_append', "        ON CONFLICT (instance_id, hashes) DO UPDATE SET position = EXCLUDED.position\n        WHERE t.position IS NULL\n", "        ON CONFLICT (instance_id, hashes) DO NOTHING\n"),
 ('append: tombstone rule without WHERE position IS NULL', 'jinaga_feed_log_append', "        WHERE t.position IS NULL\n", ""),
 ('append: W not moved', 'jinaga_feed_log_append', "SET watermark = i.watermark + c.n", "SET watermark = i.watermark"),
 ('append: no inserted-count check', 'jinaga_feed_log_append', "    IF inserted_count <> fresh_count THEN", "    IF false THEN"),
 ('append: lock and insert in one statement (one snapshot)', 'jinaga_feed_log_append', [(A_LOCK, A_ONE), ("        WHERE r.instance_id = ANY(locked)\n", "        WHERE r.instance_id IN (SELECT lk.instance_id FROM lk)\n")], None),
 ('removal: no FOR UPDATE', 'jinaga_feed_log_remove', LOCK, "        ORDER BY i.instance_id) AS l;"),
 ("removal: no state <> 'evicted'", 'jinaga_feed_log_remove', LIVE, "        WHERE i.instance_id = ANY($2)\n"),
 ('removal: writes instances it did not lock', 'jinaga_feed_log_remove', "    WHERE r.instance_id = ANY(locked)\n", ""),
 ('removal: DO NOTHING on a positioned row', 'jinaga_feed_log_remove', "DO UPDATE SET removed = true", "DO NOTHING"),
 ('eviction: no FOR UPDATE', 'jinaga_feed_log_evict', LOCK, "        ORDER BY i.instance_id) AS l;"),
 ('eviction: lock not in instance_id order', 'jinaga_feed_log_evict', LOCK, "        FOR UPDATE) AS l;"),
 ('eviction: lock and delete in one statement (one snapshot)', 'jinaga_feed_log_evict', None, E_ONE),
]

only = sys.argv[1:]
for i, (label, name, old, new) in enumerate(mutations):
    if only and str(i) not in only: continue
    block = fn_block(name)
    if isinstance(old, list):
        mutated = block
        for o, n in old:
            assert o in mutated, label
            mutated = mutated.replace(o, n, 1)
    elif old is None:
        s = block.index(E_LOCK_START); e = block.index("    PERFORM set_config('search_path', caller_path, true);", s)
        mutated = block[:s] + new + block[e:]
    else:
        assert old in block, label
        mutated = block.replace(old, new, 1)
    apply(mutated)
    try:
        subprocess.run(['npx','jest','feed-log','--forceExit','--json','--outputFile=%s/s%d.json' % (OUT, i)], cwd=TESTDIR, capture_output=True, text=True)
        r = json.load(open('%s/s%d.json' % (OUT, i)))
        failed = [a['title'] for t in r['testResults'] for a in t['assertionResults'] if a['status'] == 'failed']
        if r['numRuntimeErrorTestSuites']: failed.append('SUITE ERROR')
    finally:
        apply(block)
    print(json.dumps({'mutation': label, 'failed': failed}), flush=True)
