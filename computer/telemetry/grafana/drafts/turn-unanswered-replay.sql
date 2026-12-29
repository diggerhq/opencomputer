WITH
st AS (SELECT turn_id, any(session_key) AS sk, any(org_id) AS org, min(occurred_at) AS t0 FROM calvin_events
  WHERE event_name = 'turn.started' AND occurred_at > '2026-12-15 00:00:00' AND NOT synthetic AND session_key != '' GROUP BY turn_id),
en AS (SELECT turn_id, max(occurred_at) AS t1, any(outcome) AS outcome, any(error_code) AS code,
    any(JSONExtractInt(data, 'input_tokens') + JSONExtractInt(data, 'output_tokens')) AS tok
  FROM calvin_events WHERE event_name IN ('turn.ended', 'turn.abandoned') AND occurred_at > '2026-12-15 00:00:00' AND NOT synthetic GROUP BY turn_id),
mr AS (SELECT session_key, occurred_at AS t, outcome AS o, provider AS p, JSONExtractInt(data, 'status') AS status FROM calvin_events
  WHERE event_name = 'model.request' AND occurred_at > '2026-12-15 00:00:00' AND NOT synthetic AND session_key != ''
    AND JSONExtractString(data, 'route') IN ('messages', 'responses', 'responses_ws') LIMIT 1 BY event_id),
tt AS (SELECT st.turn_id AS turn_id, st.sk AS sk, st.org AS org, st.t0 AS t0, en.t1 AS t1, en.outcome AS outcome, en.code AS code, en.tok AS tok
  FROM st JOIN en ON en.turn_id = st.turn_id),
j AS (SELECT tt.turn_id AS turn_id, any(tt.sk) AS sk2, any(tt.org) AS org2, min(tt.t0) AS t0, any(tt.outcome) AS oc, any(tt.code) AS cd, any(tt.tok) AS tk,
    countIf(mr.t >= tt.t0 AND mr.t <= tt.t1 + INTERVAL 2 SECOND) AS n_req,
    countIf(mr.t >= tt.t0 AND mr.t <= tt.t1 + INTERVAL 2 SECOND AND mr.o = 'completed') AS n_ok,
    countIf(mr.t >= tt.t0 AND mr.t <= tt.t1 + INTERVAL 2 SECOND AND mr.o = 'failed') AS n_fail,
    groupUniqArrayIf(concat(mr.p, ':', toString(mr.status)), mr.t >= tt.t0 AND mr.t <= tt.t1 + INTERVAL 2 SECOND AND mr.o = 'failed') AS fails
  FROM tt LEFT JOIN mr ON mr.session_key = tt.sk GROUP BY tt.turn_id)
SELECT toDate(t0) AS day, oc, cd, n_req = 0 AS no_req, n_ok = 0 AND n_fail > 0 AS unanswered, tk = 0 AS zero_tok, count() AS turns, uniqExact(sk2) AS sessions, uniqExact(org2) AS orgs, groupUniqArrayArray(fails) AS fails
FROM j GROUP BY day, oc, cd, no_req, unanswered, zero_tok HAVING unanswered OR zero_tok OR no_req ORDER BY day, turns DESC FORMAT JSON
