// Alert delivery (work 216, track 2). Alerts go to the SRE bot, which runs on
// the product the rules watch. These rules watch the delivery itself, from
// Grafana Cloud's own usage metrics, so they hold while Tinybird or the product
// is down. They carry `route: person`: provision.mjs sends them by email only,
// never to the bot they are about.

export const USAGE_DATASOURCE_UID = 'grafanacloud-usage';
export const STACK_ID = '1876893';

function promRule({ uid, title, expr, forDur, summary }) {
  return {
    uid,
    title,
    condition: 'C',
    data: [
      {
        refId: 'A',
        relativeTimeRange: { from: 600, to: 0 },
        datasourceUid: USAGE_DATASOURCE_UID,
        model: { refId: 'A', expr, instant: true, range: false },
      },
      { refId: 'B', datasourceUid: '__expr__', model: { refId: 'B', type: 'reduce', expression: 'A', reducer: 'last' } },
      {
        refId: 'C',
        datasourceUid: '__expr__',
        model: { refId: 'C', type: 'threshold', expression: 'B', conditions: [{ evaluator: { type: 'gt', params: [0] } }] },
      },
    ],
    noDataState: 'OK',
    execErrState: 'Alerting',
    for: forDur,
    annotations: { summary, description: 'Value {{ $values.B.Value }}. Runbook: serverless-agents-ws work/216, track 2.' },
    labels: { team: 'calvin', route: 'person' },
  };
}

export const deliveryRules = () => [
  promRule({
    uid: 'calvin-delivery-bot-failed',
    title: 'Alerts are not reaching the SRE bot',
    // The bot's contact point is the only webhook on the stack. One failed send (after Grafana's own retries) is enough:
    // a firing alert is notified once per group interval, so a failure that waits for a second one can sit for hours.
    // Except the first ever: Grafana creates the counter at 1, so rate() reads it as 0 (seen in the 2026-12-28 test).
    expr: `sum(grafanacloud_grafana_instance_alerting_notifications_failed_total:rate5m{stack_id="${STACK_ID}", integration="webhook"}) or vector(0)`,
    forDur: '0s',
    summary: 'Grafana could not deliver an alert to the SRE bot (POST /bots/{bot}/tell failed). Look at the firing rules in the Calvin folder yourself: the bot has not seen them.',
  }),
  promRule({
    uid: 'calvin-delivery-rules-failing',
    title: 'Alert rules cannot be evaluated',
    // Tinybird blips fail a single evaluation now and then; 30 minutes of failures means the rules are blind.
    expr: `sum(grafanacloud_grafana_instance_alerting_rule_evaluation_failures_total:rate5m{stack_id="${STACK_ID}"}) or vector(0)`,
    forDur: '30m',
    summary: 'Calvin alert rules have failed to evaluate for 30 minutes (Tinybird or the data source). Until fixed, no rule can fire.',
  }),
];

// The collector's /healthz, polled by Grafana Cloud through its Infinity data source: nothing of OpenComputer
// in the path. It answers 503 {ok:false, missing:[…]} when a secret is missing (opencomputer#1787), and every
// host and runner event is then refused. A non-2xx, a body that is not JSON, or no answer is a query error,
// which fires (execErrState); a 200 counts 1.
export const HEALTHZ_URL = 'https://telemetry.opencomputer.dev/healthz';

export const outsideRules = () => [
  {
    uid: 'calvin-outside-telemetry-healthz',
    title: 'Telemetry collector unhealthy (outside check)',
    condition: 'C',
    data: [
      {
        refId: 'A',
        relativeTimeRange: { from: 300, to: 0 },
        datasourceUid: 'grafanacloud-infinity',
        model: {
          refId: 'A',
          type: 'json',
          source: 'url',
          format: 'table',
          parser: 'backend',
          url: HEALTHZ_URL,
          url_options: { method: 'GET' },
          root_selector: '',
          columns: [],
          summarizeExpression: 'count(ok)',
        },
      },
      { refId: 'B', datasourceUid: '__expr__', model: { refId: 'B', type: 'reduce', expression: 'A', reducer: 'last' } },
      {
        refId: 'C',
        datasourceUid: '__expr__',
        model: { refId: 'C', type: 'threshold', expression: 'B', conditions: [{ evaluator: { type: 'lt', params: [1] } }] },
      },
    ],
    noDataState: 'Alerting',
    execErrState: 'Alerting',
    // One failed poll is a network blip; five minutes of them is the collector.
    for: '5m',
    annotations: {
      summary: `${HEALTHZ_URL} has not answered 200 for 5 minutes. A 503 names the missing secrets; hosts keep their spools and retry, so nothing is lost until disks fill.`,
      description: 'Runbook: serverless-agents-ws work/216, Track 1 note on the collector.',
    },
    // To the bot and, since it may be the bot's own product that is down, to a person.
    labels: { team: 'calvin', email: 'true' },
  },
];
