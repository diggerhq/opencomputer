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
