// Tells CloudWatch how full the server is, once a minute, so an alarm can
// email whoever runs it before players are turned away. On only when
// METRICS_NAMESPACE is set, which only the live server should have: a
// throwaway test server must not report as if it were the live one.
//
// It talks to AWS without the AWS SDK, which would be the server's largest
// dependency by far for one request a minute. The request is a plain form
// post, signed with the instance role's temporary keys (AWS Signature
// Version 4). The keys, and the region, come from the instance's metadata
// service.

import { createHash, createHmac } from 'node:crypto';

export interface Metric {
  name: string;
  value: number;
  unit: 'Count' | 'Percent';
  /** What sets this figure apart from others of the same name: which game process it is from. */
  dimensions?: Record<string, string>;
}

/**
 * A process's figures as it reports them: each one twice. Once with no
 * dimension, where every process of the machine reports under the same
 * name, and once under `Process`, its own number, where it reports alone.
 *
 * Read with the statistic Maximum, the first gives the fullest process and
 * the longest line, which is what the alarms ask about. The second shows one
 * process, and is how an alarm tells that one of several has gone quiet.
 */
export function forProcess(metrics: Metric[], process: number): Metric[] {
  return [
    ...metrics,
    ...metrics.map((metric) => ({ ...metric, dimensions: { ...metric.dimensions, Process: String(process) } })),
  ];
}

export interface Credentials {
  accessKeyId: string;
  secretAccessKey: string;
  /** Temporary keys come with one, and it is signed and sent with them. */
  sessionToken?: string;
}

interface SignedRequest {
  method: string;
  host: string;
  path: string;
  /** Headers to sign and send, besides `host` and the date. */
  headers: Record<string, string>;
  body: string;
}

const sha256 = (data: string) => createHash('sha256').update(data).digest('hex');
const hmac = (key: string | Buffer, data: string) => createHmac('sha256', key).update(data).digest();

/**
 * The headers that sign `request` for `service` in `region`: everything to
 * send but `host`. The query string is not supported, because nothing here
 * needs one.
 */
export function sign(
  request: SignedRequest,
  credentials: Credentials,
  region: string,
  service: string,
  now: Date,
): Record<string, string> {
  const stamp = now.toISOString().replace(/[-:]|\.\d{3}/g, ''); // 20150830T123600Z
  const day = stamp.slice(0, 8);
  const headers: Record<string, string> = { ...request.headers, 'x-amz-date': stamp };
  if (credentials.sessionToken) headers['x-amz-security-token'] = credentials.sessionToken;
  const signed = Object.entries({ ...headers, host: request.host })
    .map(([name, value]) => [name.toLowerCase(), value.trim().replace(/\s+/g, ' ')])
    .sort(([a], [b]) => (a < b ? -1 : 1));
  const names = signed.map(([name]) => name).join(';');
  const canonical = [
    request.method,
    request.path,
    '',
    ...signed.map(([name, value]) => `${name}:${value}`),
    '',
    names,
    sha256(request.body),
  ].join('\n');
  const scope = `${day}/${region}/${service}/aws4_request`;
  const toSign = ['AWS4-HMAC-SHA256', stamp, scope, sha256(canonical)].join('\n');
  const key = [day, region, service, 'aws4_request'].reduce<string | Buffer>(
    (k, part) => hmac(k, part),
    `AWS4${credentials.secretAccessKey}`,
  );
  const signature = hmac(key, toSign).toString('hex');
  return {
    ...headers,
    authorization:
      `AWS4-HMAC-SHA256 Credential=${credentials.accessKeyId}/${scope}, SignedHeaders=${names}, Signature=${signature}`,
  };
}

/** PutMetricData as the form CloudWatch's query API takes. */
export function putMetricDataBody(namespace: string, metrics: Metric[]): string {
  const fields: [string, string][] = [
    ['Action', 'PutMetricData'],
    ['Version', '2010-08-01'],
    ['Namespace', namespace],
  ];
  metrics.forEach((metric, i) => {
    const member = `MetricData.member.${i + 1}`;
    fields.push(
      [`${member}.MetricName`, metric.name],
      [`${member}.Value`, String(metric.value)],
      [`${member}.Unit`, metric.unit],
    );
    Object.entries(metric.dimensions ?? {}).forEach(([name, value], j) => {
      fields.push(
        [`${member}.Dimensions.member.${j + 1}.Name`, name],
        [`${member}.Dimensions.member.${j + 1}.Value`, value],
      );
    });
  });
  return fields.map(([name, value]) => `${encodeURIComponent(name)}=${encodeURIComponent(value)}`).join('&');
}

const METADATA = 'http://169.254.169.254/latest';
/** Keys are fetched again this long before they run out. */
const REFRESH_BEFORE_MS = 5 * 60_000;
const REQUEST_TIMEOUT_MS = 5000;

export interface ReporterOptions {
  namespace: string;
  /** What to report now. */
  read: () => Metric[];
  fetch?: typeof fetch;
  now?: () => number;
  log?: (message: string) => void;
}

/**
 * Something that reports to CloudWatch when asked. A report that fails is
 * dropped: the next is a minute away, and the alarms treat a gap as the
 * server not reporting. It never throws.
 */
export function createReporter(options: ReporterOptions): { report: () => Promise<boolean> } {
  const { namespace, read, fetch: request = fetch, now = Date.now, log = console.error } = options;
  let region: string | undefined;
  let keys: (Credentials & { expiresAt: number }) | undefined;
  /** Whether the last report failed, so a run of failures is logged once and its end once. */
  let failing = false;

  async function metadata(path: string, token: string): Promise<string> {
    const response = await request(`${METADATA}/meta-data/${path}`, {
      headers: { 'x-aws-ec2-metadata-token': token },
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    if (!response.ok) throw new Error(`the instance's metadata answered ${response.status} for ${path}`);
    return response.text();
  }

  async function identity(): Promise<{ region: string; keys: Credentials }> {
    if (region && keys && keys.expiresAt - now() > REFRESH_BEFORE_MS) return { region, keys };
    const session = await request(`${METADATA}/api/token`, {
      method: 'PUT',
      headers: { 'x-aws-ec2-metadata-token-ttl-seconds': '300' },
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    if (!session.ok) throw new Error(`the instance's metadata answered ${session.status} for a session token`);
    const token = await session.text();
    region ??= (await metadata('placement/region', token)).trim();
    const role = (await metadata('iam/security-credentials/', token)).trim().split('\n')[0];
    const granted = JSON.parse(await metadata(`iam/security-credentials/${role}`, token));
    keys = {
      accessKeyId: granted.AccessKeyId,
      secretAccessKey: granted.SecretAccessKey,
      sessionToken: granted.Token,
      expiresAt: Date.parse(granted.Expiration),
    };
    return { region, keys };
  }

  async function report(): Promise<boolean> {
    try {
      const who = await identity();
      const host = `monitoring.${who.region}.amazonaws.com`;
      const body = putMetricDataBody(namespace, read());
      const headers = sign(
        {
          method: 'POST',
          host,
          path: '/',
          headers: { 'content-type': 'application/x-www-form-urlencoded; charset=utf-8' },
          body,
        },
        who.keys,
        who.region,
        'monitoring',
        new Date(now()),
      );
      const response = await request(`https://${host}/`, {
        method: 'POST',
        headers,
        body,
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
      if (!response.ok) {
        // Keys that were refused are not used again.
        if (response.status === 403) keys = undefined;
        throw new Error(
          `CloudWatch answered ${response.status}: ${(await response.text()).replace(/\s+/g, ' ').slice(0, 300)}`,
        );
      }
      if (failing) log('Reporting to CloudWatch again.');
      failing = false;
      return true;
    } catch (error) {
      if (!failing) {
        const why = error instanceof Error ? error.message : String(error);
        log(`Could not report to CloudWatch; trying again each minute: ${why}`);
      }
      failing = true;
      return false;
    }
  }
  return { report };
}

/** Reports now and then every `everyMs`. Returns what stops it. */
export function reportEvery(everyMs: number, options: ReporterOptions): () => void {
  const reporter = createReporter(options);
  void reporter.report();
  const timer = setInterval(() => void reporter.report(), everyMs);
  timer.unref();
  return () => clearInterval(timer);
}
