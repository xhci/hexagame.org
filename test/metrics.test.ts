// What the server tells CloudWatch, and how it signs the request. No test here talks to AWS:
// the metadata service and CloudWatch are stand-ins.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createReporter, forProcess, putMetricDataBody, sign, type Metric } from '../backend/metrics.ts';
import { AdmissionQueue } from '../backend/queue.ts';

// AWS's own examples for Signature Version 4 (its "aws-sig-v4-test-suite"):
// these keys, this moment, and the signatures every implementation must get.
const example = { accessKeyId: 'AKIDEXAMPLE', secretAccessKey: 'wJalrXUtnFEMI/K7MDENG+bPxRfiCYEXAMPLEKEY' };
const moment = new Date('2015-08-30T12:36:00Z');

test('a signed request matches the signatures AWS publishes for its examples', () => {
  const vanilla = sign(
    { method: 'GET', host: 'example.amazonaws.com', path: '/', headers: {}, body: '' },
    example,
    'us-east-1',
    'service',
    moment,
  );
  assert.equal(vanilla['x-amz-date'], '20150830T123600Z');
  assert.equal(
    vanilla.authorization,
    'AWS4-HMAC-SHA256 Credential=AKIDEXAMPLE/20150830/us-east-1/service/aws4_request, ' +
      'SignedHeaders=host;x-amz-date, ' +
      'Signature=5fa00fa31553b73ebf1942676e86291e8372ff2a2260956d9b8aae1d763fbf31',
  );
  const form = sign(
    {
      method: 'POST',
      host: 'example.amazonaws.com',
      path: '/',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: 'Param1=value1',
    },
    example,
    'us-east-1',
    'service',
    moment,
  );
  assert.equal(
    form.authorization,
    'AWS4-HMAC-SHA256 Credential=AKIDEXAMPLE/20150830/us-east-1/service/aws4_request, ' +
      'SignedHeaders=content-type;host;x-amz-date, ' +
      'Signature=ff11897932ad3f4e8b18135d722051e5ac45fc38421b1da7b9d196a0fe09473a',
  );
});

test('temporary keys sign and send their session token, and the body changes the signature', () => {
  const request = {
    method: 'POST',
    host: 'monitoring.us-west-2.amazonaws.com',
    path: '/',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: 'a=1',
  };
  const signed = sign(request, { ...example, sessionToken: 'a token' }, 'us-west-2', 'monitoring', moment);
  assert.equal(signed['x-amz-security-token'], 'a token');
  assert.match(signed.authorization, /SignedHeaders=content-type;host;x-amz-date;x-amz-security-token, /);
  assert.match(signed.authorization, /Credential=AKIDEXAMPLE\/20150830\/us-west-2\/monitoring\/aws4_request/);
  const other = sign(
    { ...request, body: 'a=2' },
    { ...example, sessionToken: 'a token' },
    'us-west-2',
    'monitoring',
    moment,
  );
  assert.notEqual(other.authorization, signed.authorization);
  assert.equal('host' in signed, false, "the host header is the request's own to send");
});

const metrics: Metric[] = [
  { name: 'Connections', value: 2520, unit: 'Count' },
  { name: 'ConnectionsPercent', value: 70, unit: 'Percent' },
  { name: 'Waiting', value: 0, unit: 'Count' },
];

test("metrics are sent as the form CloudWatch's PutMetricData takes", () => {
  assert.equal(
    putMetricDataBody('Hexagame', metrics),
    'Action=PutMetricData&Version=2010-08-01&Namespace=Hexagame' +
      '&MetricData.member.1.MetricName=Connections&MetricData.member.1.Value=2520&MetricData.member.1.Unit=Count' +
      '&MetricData.member.2.MetricName=ConnectionsPercent&MetricData.member.2.Value=70&MetricData.member.2.Unit=Percent' +
      '&MetricData.member.3.MetricName=Waiting&MetricData.member.3.Value=0&MetricData.member.3.Unit=Count',
  );
  assert.match(putMetricDataBody('A space & more', []), /Namespace=A%20space%20%26%20more$/);
});

test('a process reports each figure twice: for the machine, and under its own number', () => {
  const reported = forProcess(metrics, 2);
  assert.deepEqual(reported.slice(0, 3), metrics, 'first as they are, with nothing to tell the processes apart');
  assert.deepEqual(
    reported.slice(3),
    metrics.map(metric => ({ ...metric, dimensions: { Process: '2' } })),
  );
  assert.equal(forProcess(metrics, 0)[3].dimensions?.Process, '0', 'the first process too');
  // A dimension goes with its metric as a numbered name and value, as CloudWatch's query API
  // takes a list.
  assert.equal(
    putMetricDataBody('Hexagame', reported.slice(2, 4)),
    'Action=PutMetricData&Version=2010-08-01&Namespace=Hexagame' +
      '&MetricData.member.1.MetricName=Waiting&MetricData.member.1.Value=0&MetricData.member.1.Unit=Count' +
      '&MetricData.member.2.MetricName=Connections&MetricData.member.2.Value=2520&MetricData.member.2.Unit=Count' +
      '&MetricData.member.2.Dimensions.member.1.Name=Process&MetricData.member.2.Dimensions.member.1.Value=2',
  );
  const two = putMetricDataBody('Hexagame', [
    { name: 'Waiting', value: 1, unit: 'Count', dimensions: { Process: '1', 'A name': 'a & b' } },
  ]);
  assert.match(
    two,
    /Dimensions\.member\.1\.Name=Process&MetricData\.member\.1\.Dimensions\.member\.1\.Value=1&MetricData\.member\.1\.Dimensions\.member\.2\.Name=A%20name&MetricData\.member\.1\.Dimensions\.member\.2\.Value=a%20%26%20b$/,
  );
});

/** The instance's metadata service and CloudWatch, as far as the reporter uses them. */
function aws(options: { expiresInMs?: number } = {}) {
  const calls: {
    url: string;
    method: string;
    headers: Record<string, string>;
    body?: string;
  }[] = [];
  const logged: string[] = [];
  let time = Date.parse('2026-12-02T10:00:00Z');
  let status = 200,
    keySerial = 0,
    metadataDown = false;
  const answer = (body: string, code = 200) =>
    ({ ok: code >= 200 && code < 300, status: code, text: async () => body }) as Response;
  const reporter = createReporter({
    namespace: 'Hexagame',
    read: () => metrics,
    now: () => time,
    log: message => logged.push(message),
    fetch: (async (url: string, init: RequestInit = {}) => {
      const headers = Object.fromEntries(
        Object.entries((init.headers as Record<string, string>) ?? {}).map(([k, v]) => [k.toLowerCase(), v]),
      );
      calls.push({ url, method: init.method ?? 'GET', headers, body: init.body as string | undefined });
      if (url.startsWith('http://169.254.169.254/')) {
        if (metadataDown) throw new TypeError('fetch failed');
        if (url.endsWith('/api/token')) return answer('session');
        if (headers['x-aws-ec2-metadata-token'] !== 'session') return answer('', 401);
        if (url.endsWith('/placement/region')) return answer('us-west-2\n');
        if (url.endsWith('/security-credentials/')) return answer('GameServerRole\n');
        if (url.endsWith('/security-credentials/GameServerRole')) {
          keySerial++;
          return answer(
            JSON.stringify({
              AccessKeyId: `KEY${keySerial}`,
              SecretAccessKey: 'secret',
              Token: `token${keySerial}`,
              Expiration: new Date(time + (options.expiresInMs ?? 6 * 3600_000)).toISOString(),
            }),
          );
        }
        return answer('', 404);
      }
      return answer(
        status === 200
          ? '<PutMetricDataResponse/>'
          : '<ErrorResponse><Error><Code>AccessDenied</Code></Error></ErrorResponse>',
        status,
      );
    }) as typeof fetch,
  });
  return {
    reporter,
    calls,
    logged,
    later(ms: number) {
      time += ms;
    },
    cloudWatchAnswers(code: number) {
      status = code;
    },
    metadataIsDown(down: boolean) {
      metadataDown = down;
    },
    posts: () => calls.filter(call => call.url === 'https://monitoring.us-west-2.amazonaws.com/'),
    metadataCalls: () => calls.filter(call => call.url.startsWith('http://169.254.169.254/')).length,
  };
}

test('a report asks the instance who it is, then posts the signed metrics to its region', async () => {
  const f = aws();
  assert.equal(await f.reporter.report(), true);
  assert.equal(f.calls[0].method, 'PUT', 'a metadata session comes first (IMDSv2)');
  const [post] = f.posts();
  assert.equal(post.method, 'POST');
  assert.equal(post.body, putMetricDataBody('Hexagame', metrics));
  assert.equal(post.headers['x-amz-security-token'], 'token1');
  assert.match(
    post.headers.authorization,
    /^AWS4-HMAC-SHA256 Credential=KEY1\/20261202\/us-west-2\/monitoring\/aws4_request, /,
  );
  assert.deepEqual(f.logged, []);
});

test('keys are kept between reports and fetched again before they run out', async () => {
  const f = aws({ expiresInMs: 20 * 60_000 });
  await f.reporter.report();
  const first = f.metadataCalls();
  f.later(60_000);
  await f.reporter.report();
  assert.equal(f.metadataCalls(), first, 'nothing asked again a minute later');
  f.later(15 * 60_000);
  await f.reporter.report();
  assert.ok(f.metadataCalls() > first, 'asked again with 4 minutes left');
  assert.match(f.posts()[2].headers.authorization, /Credential=KEY2\//);
});

test('a refusal is logged once, the keys are dropped, and the end of the trouble is logged once', async () => {
  const f = aws();
  f.cloudWatchAnswers(403);
  assert.equal(await f.reporter.report(), false);
  assert.equal(await f.reporter.report(), false);
  assert.equal(f.logged.length, 1);
  assert.match(f.logged[0], /Could not report to CloudWatch.*403.*AccessDenied/);
  assert.match(f.posts()[1].headers.authorization, /Credential=KEY2\//, 'refused keys are not used again');
  f.cloudWatchAnswers(200);
  assert.equal(await f.reporter.report(), true);
  assert.deepEqual(f.logged.slice(1), ['Reporting to CloudWatch again.']);
});

test('with no metadata service (a laptop, a container) a report fails quietly and never throws', async () => {
  const f = aws();
  f.metadataIsDown(true);
  assert.equal(await f.reporter.report(), false);
  assert.equal(await f.reporter.report(), false);
  assert.equal(f.posts().length, 0);
  assert.equal(f.logged.length, 1);
});

test('the line counts the people still waiting, not those it has let in', () => {
  let open = 0;
  const queue = new AdmissionQueue({
    limit: () => 2,
    connections: () => open,
    connectionsFrom: () => 0,
    maxPerAddress: 50,
  });
  assert.equal(queue.waiting(), 0);
  for (const address of ['a', 'b']) queue.enter('create', address);
  assert.equal(queue.waiting(), 0, 'both were let in at once');
  open = 2;
  for (const address of ['c', 'd', 'e']) queue.enter('create', address);
  assert.equal(queue.waiting(), 3);
  assert.equal(queue.length(), 5);
});
