# Telemetry

A mind reads its own telemetry with one call: `await itx.telemetry.query(sql, { hours })`. It
answers `{ rows, sql, dataset?, truncated?, notice? }`: at most 1,000 rows, and the SQL
that ran. `truncated: true` says that 1,000 rows came back and more may match: aggregate, or page
with `LIMIT` and `OFFSET`.

The query reads one of two stores. The FROM decides which (`isTelemetryDatasetQuery`,
`core/lib/src/api.ts`).

## Cloudflare's own datasets: no token

Cloudflare keeps every Worker's logs, spans, invocations and errors, and the stack's metrics. The
Telemetry Worker reads them through its Analytics SQL binding (`ANALYTICS`), which needs no API
token, in every telemetry mode. Write Cloudflare's own SQL with Cloudflare's own names, as
[Cloudflare's docs](https://developers.cloudflare.com/analytics/sql-api/) write it:

| Dataset                     | What it holds                         | Worker column | Time column | `hours` at most |
| --------------------------- | ------------------------------------- | ------------- | ----------- | --------------- |
| `logs.workersLogs`          | every log line and invocation log     | `scriptName`  | `timestamp` | 168             |
| `logs.traces`               | every span (OpenTelemetry)            | `serviceName` | `startTime` | 168             |
| `logs.issues`               | every error, unsampled                | `scriptName`  | `timestamp` | 168             |
| `events.workersInvocations` | every invocation, with CPU and status | `scriptName`  | `timestamp` | 768             |
| `metrics`                   | the stack's own Analytics Engine data | —             | `timestamp` | 768             |

`hours` is 24 by default. Cloudflare keeps the logs 7 days and the other two 90 days, but one query
reads at most 32 days (2,764,800 seconds). The columns of each dataset:
`https://api.cloudflare.com/client/v4/analytics/sql/introspection?dataset_name=<dataset>&include_columns=true`.

**Whose rows.** The account holds other Workers too. A query reads the rows of the Workers of
the mind's own stack, and of no other Worker. Of the logs, issues and invocations it reads every
Worker of the stack (`workerNamesWhoseLogsQueriesRead`: mind, boundary, auth, secrets and
telemetry). So a mind's agent reads every log line of its auth and secrets Workers: those Workers
log paths, verbs, outcomes and ids, and must never log a secret's value or a token. Of the spans
(`logs.traces`) it reads the mind Worker's and the boundary Worker's alone
(`workerNamesThatQueriesReadWhole`): a span of the vault's outbound fetch can hold a secret's
value, in a URL or a header.
`metrics` is the stack's own dataset, all of it. The Telemetry Worker puts the cut into the
caller's text (`core/telemetry-worker/src/store-query.ts`):

```sql
WHERE (scriptName IN ($itx_worker_0, $itx_worker_1, …) AND timestamp >= $itx_since) AND (<your WHERE>)
```

With no WHERE of yours, the right side is `(TRUE)`, so the shape is always one. An `OR` in your
WHERE, a `GROUP BY` or a `HAVING` cannot undo it. The text that is sent, the physical name of
`metrics` in it, is parsed again to prove that the WHERE is one AND, its left side exactly the cut,
its right side exactly your WHERE as parsed from your SQL, over the one dataset, with a LIMIT of at
most 1,000. Anything else is refused. A row cap of `LIMIT 1000` goes on the end. An answer over
8 MiB of JSON is refused: select fewer columns or rows.

**The dialect.** One SELECT over one dataset. No JOIN, UNION, subquery, derived table, CTE or
window function, no comment, `;`, backslash, backtick or `$` (a `$` may stand in a string that
holds no `$itx_`: `attributes['$workers.entrypoint'] = 'Door'`). No alias may take the name of the
cut's columns. Column names are case-sensitive (`scriptName`); never alias a column `message`.
**Sampling.** Each row carries `sampleInterval`: the rows it stands for. `count()`, `sum(x)` and
`avg(x)` ARE ALREADY WEIGHTED BY IT, in every dataset: `count()` answers the sum of the kept rows'
`sampleInterval`, and `sum(x)` the sum of `x * sampleInterval`. So count with `count()` and total
with `sum(x)`. NEVER MULTIPLY BY `sampleInterval`: `sum(sampleInterval)` and
`sum(x * sampleInterval)` weight each row twice. Measured on 4 Dec 2026:

- `metrics` (Analytics Engine samples when a point is written, 1 to 70 in a month). The
  `event.committed` points of five context paths over one hour, against the events that each
  path's own log holds for that hour:

  | Path                          | In the log | `sum(double1)` | `sum(double1 * sampleInterval)` |
  | ----------------------------- | ---------- | -------------- | ------------------------------- |
  | `/secrets/mixedbread`         | 3,336      | 3,375          | 6,515                           |
  | `/agents/meet2/real-1204`     | 3,109      | 3,244          | 16,346                          |
  | `/agents/engineering-manager` | 1,002      | 1,010          | 3,274                           |
  | `/agents/sysadmin`            | 713        | 712            | 2,422                           |
  | `/task-files/task-board`      | 166        | 170            | 372                             |

  (A point's time is its write, some seconds after the event's, so an hour's two edges differ.)
  Grouped by `sampleInterval`, each group's `count()` is a whole multiple of its interval (210 at
  70, 34 at 17), and `avg(sampleInterval)` is `sum(sampleInterval) / count()`. The same read
  answers the same numbers with `hours` 3, 24, 168 and 768. Until 4 Dec 2026 this file said to
  count `metrics` with `sum(sampleInterval)`: that overcounted, 3.5 times for a day of one type.
- `events.workersInvocations` samples when it is written too, and its `count()` is weighted the
  same way (each group a whole multiple of its interval: 1,681 at 41, 1,160 at 290). No exact
  count of invocations was read against it.
- `logs.workersLogs` and `logs.traces` sample when they are read (a 24-hour read took 1 log
  line in 10 and 1 span in 100). Measured on 22 Nov 2026: `count()` 5,700 against the exact 5,538
  log lines, 34,790 against the exact 35,581 spans.
- `logs.issues`: not measured, and it has no `sampleInterval`. Cloudflare's docs say it is not
  sampled.

The rows that were kept: `sum(1 / sampleInterval)`. A SELECT with no aggregate answers the kept
rows themselves, each with its `sampleInterval`.

`quantileWeighted(0.95, x, sampleInterval)` takes a percentile, and it is the one function that
needs the weight from you: with the weight `1` it reads the kept rows unweighted (measured on
`metrics`, 4 Dec 2026). A sampled dataset refuses `max()` and `min()` (use
`APPROX_MAX` and `APPROX_MIN`) and `COUNT(DISTINCT)`. There is no regex, no `path()` and no
`splitByChar()`. A time is compared as an ISO text (`timestamp >= '2026-11-22T13:00:00Z'`) or
as `NOW() - INTERVAL '10' MINUTE`; `toDateTime('…')` is refused (measured 22 Nov 2026). Booleans come back as 0 and 1. `attributes['k'] <> ''` keeps the rows that have
the key when its value is a text; a number never matches it, so `attributes['k'] >= 0` keeps those
(`wakeMs` of `context.woken`: 0 lines against 906, 6 Dec 2026). `IS NULL` on one is refused. A
value of `attributes` is only compared, grouped, or given to `avg`, `sum` and `APPROX_MAX`:
`quantileWeighted` of one is refused ("JSON attributes must be compared, grouped directly"), and so is
`toFloat64OrZero`, so a percentile of one is taken from its rows. Every row of the logs carries the full URL with its query
string, in `url`, `message` and `error`.

**Errors.** Cloudflare's own words follow ours, for every dataset: "… Cloudflare's Analytics SQL
said: …", on one line and at most 2,000 characters. The binding reads the whole account, so the
words of an error that a row raised (a cast or a parse that failed) may quote a value of a row
that the cut keeps out, another mind's on the same account among them: the minds of one account
trust each other. Put no mind that the others must not read on an account with them. The rows
that a query answers stay cut, and the words are never logged. A refused query throws `INVALID_INPUT` with a fixed sentence: `MAX` or `MIN` on a
sampled dataset (use `APPROX_MAX` or `APPROX_MIN`), a column that the dataset does not have, a
function that Analytics SQL does not support, a time range over what one query reads, or a
subquery. Any other refusal says "refused the query", with Cloudflare's numeric code when it has
one. A failure that may pass when asked again keeps workerd's `retryable` stamp. A refusal
is the telemetry Worker's answer, which the mind throws to the caller: it is no exception row of
the telemetry Worker or of the Boundary, and a failure still is.

**Approval.** `itx.telemetry.query` is the platform's alone, under that one name: no rule of the
template points it away, so an approval rule that names it holds every call of that name.

**A request that the edge cache answered.** The boundary answers a GET of a mind host from
Cloudflare's cache when the stored answer says `public` and `immutable`
(`core/boundary-worker/src/http.ts` `edgeCachedPublicImmutable`). The mind Worker has no row for
such a request. The boundary Worker has its invocation row as for any request, and one line more
in the same invocation: `{ event: "boundary.edge-cache-hit", host, path }`. The answer itself
carries `x-iterate-edge-cache: hit`.

**How long a context's wake held its first call.** The `context.woken` line of a context's wake
has `wakeMs`, from just before its constructor's `blockConcurrencyWhile` to that block's end, and
`facetsMs`, the part of it that started the facets of its last incarnation. `facetsStarted` names
those facets, the slowest first, and `slowestFacet` and `slowestFacetMs` the one that held the wake
longest, and `facetMs.<name>` each one's (`core/itx/src/context/residency.ts` `wakeLogDetail`). Each is I/O wait, not CPU: in
workerd `Date.now()` moves only at I/O, so pure CPU reads 0, and the isolate's start before the
constructor is in none of them. Each facet's ms runs from the batch's start until that facet's
start answered: the starts run side by side. On 6 Dec 2026 `wakeMs` equalled `facetsMs` on every
line; warm, p50 27 ms and p90 133 ms. The invocation's `cpuTimeMs` is the other half.

**Replacing a stored child.** One synchronous `facet.activation_ms` point per activation
separates the caller's preparation, time queued behind another open, the child open itself
and any storage recovery. `blob2` is the parent path and `blob3` the child name. The original
three fields are unchanged. Use `double4 > 0` to select points with the phase breakdown.

| Column | Meaning |
| --- | --- |
| `double1` | Preparation in ms before requesting the parent input lock |
| `double2` | Entire swap in ms, including the queue and recovery, or -1 if preparation failed |
| `double3` | 1 when the real child opened |
| `double4` | Start of preparation in Unix ms |
| `double5` | Time in ms from requesting the lock to entry |
| `double6` | Time in ms from binding the class through the open reply or failure |
| `double7` | Time in ms to stop the failed child and restore the storage guard |
| `double8` | 1 only if the open watchdog fired |
| `double9` | 1 if the guard was restored after failure |
| `double10` | 1 for a changed identity replacing a child without an existing guard |
| `double11` | 1 when the first owed alarm used an early retry for the same subscription, revision and offset |

A phase that did not run takes -1 ms. A superseded publication or a new pin can skip
the open without a failure. Use `double6 >= 0 AND double3 = 0` for failed binds or opens.
The interval in `double2` already includes `double5` through `double7`. Sibling intervals can
overlap. The `prepared` flag on `worker-loader.getCode` spans and `worker-loader.built` lines
distinguishes the prepared swap from a lazy load. A hit in the Worker Loader cache may
produce neither a span nor a log line.

For a keyed call into a published config on a non-root context, a changed loader
also uses this path. A removed producer gives `double10 = 1 AND double2 = -1`.
It failed before the parent lock was requested. Check the owning publication before
retrying. A previous `facet.loaded-identity-changed` line records a proposed change
and does not establish that the old child stopped.

### Restarts during a request

A successful constructor outside the root emits one synchronous `context.ready_ms` point
when it resets unclaimed facets, recovers queued scripts or takes at least 100 ms. The root
has its own `rule_snapshot.root_ready_ms`. The other points use the path in `blob2` and
the hosting Worker revision in `blob3`. They require no log scan or storage write.

| Columns | Measurements |
| --- | --- |
| `double1` through `double4` | Total time from first JS to ready, field initialization, setup before facet restore and facet restore in ms |
| `double5` through `double7` | First JS in Unix ms, incarnation and durable head before the new wake record |
| `double8` through `double10` | Unclaimed facets reset, script runs retained for the alarm and ms since this isolate first constructed a context |

`facet.quiet_ms` measures one completed quiet sweep that found at least one unpinned
and unclaimed application facet. The eight values are elapsed ms, eligible children,
guards retained or opening, candidates skipped on recheck inside the input lock, actual
restart attempts, explicit pins at completion, start time in Unix ms and live siblings
kept warm by another pin. Columns 3, 4, 5 and 8 sum to the eligible count. A restart
attempt can still fail. No input lock is taken if all candidates are already guarded
or kept warm. A sibling can still upgrade when the publication changes.

`facet.pin` measures explicit changes to a facet's pin in the running context. Its label is
the facet name, limited to 100 characters. The first four numbers are the new state (1 pinned
or 0 released), incarnation, durable head and Unix ms. Column 5 carries the running class's
published module hash prefix (first 12 hex digits as a number, excluding `own:`, or -1
when unknown). Compare with the manifest for this module, since the newest publication
can differ from the class held by a socket. Column 6 counts requested warm siblings at
pin time. It does not assert that they are loaded. A reset can end a pin without a release
point. Compare these samples with the durable `itx/woken` incarnation, the constructor's
storage spans and the source offsets. An incarnation change alone does not name its cause.
An idle alarm may start an incarnation without recording a wake.

`facet.published_lookup_ms` measures a completed lookup for a relative facet entry that
matched a longer path in the published manifest. The label is the facet name. The numbers
are lookup time in ms, result (1 resolved memo, 2 saved files, 3 source producer), ms in the
producer including retries (−1 if unused) and finish time in Unix ms. Timing ends before
transformation or class opening. Only the caller doing the lookup records a point. Warm
isolates and other callers joining that work may have no sample. A source request with no
completion may still have a `worker-loader.produced` row.

`facet.loader_ready_ms` measures a readiness probe before an input lock. The second value
is 0 for a shared key, 1 for the separate ready-code key and 2 for a failed probe. The
`separate` flag on `worker-loader.built` identifies the latter key when its code is built.
`loaded.loaderId` identifies shared code. A tail belongs to that code across calls from
different facets and paths. For caller attribution use the invocation's trace or an explicit
path on the application event. The builder's name and site belong only to the build event.
`loaded.at` is the inner timestamp. Forwarding can lag the event.

### Connected clients

Each authenticated `/api` WebSocket gets a fresh connection ID. One socket
can carry several [app registrations](connected-apps.md), and an individual
registration can end while the socket stays open. A browser,
the extension, a Mac, an iPhone and a microcontroller use the same probe.
To read recent observations through the Analytics SQL binding, use

```js
await itx.telemetry.query(
  "SELECT timestamp, blob2 AS path, blob3 AS rpcStubKey, blob4 AS connectionId, blob5 AS reply, blob6 AS state, double1 AS pingMs, double2 AS uploadKbps, double3 AS downloadKbps, double4 AS elapsedMs, double5 AS jsonUp, double6 AS jsonDown, double7 AS binaryUp, double8 AS binaryDown, double9 AS bytesUp, double10 AS bytesDown, double11 AS measuredAt, double12 AS pingAt FROM metrics WHERE blob1 = 'api.link' ORDER BY timestamp DESC LIMIT 40",
  { hours: 1 },
)
```

| Columns | Interpretation |
| --- | --- |
| `path`, `rpcStubKey` | An accepted gadget lend identifies its context under `/gadgets/live/`. Other connections report `/` and the first accepted root name, including board names such as `itx.clients.home_assistant_voice_preview_edition`. Expressions containing arguments are excluded. Multiple lends share one socket and one set of counts. |
| `connectionId`, `state` | A random ID for this connection only. `open` is a sample. `closed` is a best-effort final interval. A recent row alone cannot prove a client is still online. |
| `measuredAt`, `elapsedMs` | End of the interval in Unix milliseconds and its actual duration. The boundary aims for 20-second intervals. `timestamp` is when the store received the point. |
| `pingAt`, `pingMs`, `reply` | Completion time in Unix milliseconds and round trip of the boundary’s Cap’n Web probe. `ok` means answered. `rpc-error` times a rejection from a peer, including older clients without a responder. For `pending`, `timeout` or `missing`, ignore both numeric fields. Zero can be a valid same-millisecond reply. |
| `uploadKbps`, `downloadKbps` | Client to boundary and boundary to client, in decimal kb/s. Multiply payload bytes by eight and divide by elapsed milliseconds. |
| `jsonUp`, `jsonDown`, `binaryUp`, `binaryDown`, `bytesUp`, `bytesDown` | Completed application frames and payload bytes in the interval. Text counts UTF-8 bytes. The WebSocket API reassembles fragments. RPC probes count. WebSocket control frames, headers and TLS overhead are outside these counts. |

The boundary also publishes `events.iterate.com/itx/link-measured` on that
path at most once a minute after application activity. This event is
ephemeral. Its payload has `connectionId`, optional `rpcStubKey`, times,
rates, `reply` and `up` and `down` with `jsonFrames`, `binaryFrames` and
`bytes`. An unanswered probe omits its times. An idle connection keeps
getting measured without waking a context just to append a heartbeat.
The SQL store samples points as described above.

### Nine examples, and two more

Each ran on 22 Nov 2026 through the Telemetry Worker's own rewrite; the three that count
`metrics` and invocations ran again on 4 Dec 2026, when their weights were put right.

What went wrong, by kind (`level` is `error`, `warn` or `info`; `error` is often empty):

```ts
await itx.telemetry.query(
  "SELECT level, substring(message, 1, 80) AS kind, count() AS times FROM logs.workersLogs WHERE level IN ('error', 'warn') OR error <> '' GROUP BY level, kind ORDER BY times DESC LIMIT 20",
  { hours: 1 },
);
```

The slowest spans, with a p95:

```ts
await itx.telemetry.query(
  "SELECT serviceName, spanName, count() AS spans, quantileWeighted(0.95, durationMs, sampleInterval) AS p95_ms FROM logs.traces GROUP BY serviceName, spanName HAVING count() >= 10 ORDER BY p95_ms DESC LIMIT 10",
  { hours: 1 },
);
```

Requests by path and status (a request's log has `logType = 'cf-worker-event'`):

```ts
await itx.telemetry.query(
  "SELECT CASE WHEN position(url, '?') > 0 THEN substring(url, 1, position(url, '?') - 1) ELSE url END AS route, httpStatus, count() AS requests FROM logs.workersLogs WHERE invocationType = 'fetch' AND logType = 'cf-worker-event' GROUP BY route, httpStatus ORDER BY requests DESC LIMIT 20",
  { hours: 1 },
);
```

What one trace did:

```ts
await itx.telemetry.query(
  "SELECT startTime, serviceName, spanName, spanId, parentSpanId, durationMs, spanStatus FROM logs.traces WHERE traceId = '<traceId>' ORDER BY startTime",
);
```

Which context a span is. A context's own calls (each of its Durable Object's entry methods, its
alarm and its sockets) and `ItxEntrypoint.get` carry the context's path in
`attributes['iterate.path']`. A span that the runtime opens under a call (a storage statement, a
call out) carries no attribute of ours: it names its Durable Object by
`attributes['cloudflare.durable_object.id']`, the same id as that object's entry spans. So read the
heaviest objects first, then their paths (measured on 6 Dec 2026: `/task-files/task-board` and
`/awake` made a quarter of the day's trace bytes; both ran that day, and a span outside any object
is the row whose `object` is null):

```ts
await itx.telemetry.query(
  "SELECT attributes['cloudflare.durable_object.id'] AS object, count() AS spans, sum(eventSizeBytes) AS bytes FROM logs.traces GROUP BY object ORDER BY bytes DESC LIMIT 10",
  { hours: 1 },
);
await itx.telemetry.query(
  "SELECT attributes['iterate.path'] AS path, attributes['cloudflare.durable_object.id'] AS object, count() AS spans FROM logs.traces WHERE attributes['iterate.path'] <> '' GROUP BY path, object ORDER BY spans DESC LIMIT 50",
  { hours: 1 },
);
```

The platform's own issues, by context path (`reportIssue`, `core/lib/src/lib.ts`: a line's fields
are its `attributes`, so a line is found by its name with `attributes['event'] = '<name>'`, not by
`message`). A context's own issue names its `path`. A line that the Workers runtime
writes itself (an invocation's log, "Worker exceeded CPU time limit", "… your Worker's code had
hung") names no context, and no code of ours can add to it: it names its Worker, its entrypoint
(`attributes['$workers.entrypoint']`) and its calls (`attributes['$workers.event.rpcMethods.0']`,
`.1` and so on, one for each call of the invocation, or
`url`). On 4 Dec 2026, 157 of an hour's 169 error lines were the runtime's own.

```ts
await itx.telemetry.query(
  "SELECT attributes['path'] AS path, attributes['failureSite'] AS site, count() AS issues FROM logs.workersLogs WHERE attributes['event'] = 'issue' GROUP BY path, site ORDER BY issues DESC LIMIT 20",
  { hours: 24 },
);
```

Invocations by Worker and status:

```ts
await itx.telemetry.query(
  "SELECT scriptName, status, count() AS invocations, quantileWeighted(0.95, cpuTimeUs, sampleInterval) AS p95_cpu_us FROM events.workersInvocations GROUP BY scriptName, status ORDER BY invocations DESC",
  { hours: 1 },
);
```

The mind's own metrics (`core/itx/src/metrics.ts` writes them):

```ts
await itx.telemetry.query(
  "SELECT blob1 AS name, count() AS points, sum(double1) AS total FROM metrics GROUP BY name ORDER BY points DESC",
);
```

**Rule reads.** `rule_snapshot.root_ms` covers reads of /. The same columns on
`rule_snapshot.context_ms` cover other owners. Ordinary successful single sends under 750 ms
to other owners are omitted, so the latter cannot measure overall latency percentiles.
Both metrics go straight to the synchronous dataset. Group by owner (`blob2`) and outcome
(`blob3`). For user impact, filter to `double4 = 1` and use `double5` on the last point of a
lookup. A background renewal that times out can precede a foreground refresh.

| Columns | Meaning in order |
| --- | --- |
| 1–5 | Elapsed ms, sends, ms since first hedge or −1, any waiting reader, total blocked ms or −1 |
| 6–9 | Start kind (cold 1, expired 2, renewal 3, prediction 4, reread 5, Worker 6, wake 7), caller start and winning handler entry in epoch ms, longest observed check delay in ms |
| 10–13 | Winning send number, send offset in ms, caller (object 1, HTTP 2, upgrade 3, session 4, RPC 5), age of that caller scope in ms |
| 14–17 | Reply (none 0, unchanged 1, plain 2, packed 3), decoded and packed bytes or −1, any decode failure |
| 18–20 | First write sync in ms (−1 absent, −2 pending, −3 failed), cumulative sends and readers |

Handler entry is −1 if unobserved. Caller and owner clocks can differ. Use spans to verify
queueing, never compute a lease or an exact network delay from their difference.
A direct foreground read has at most three sends within 3 s at root or 5 s elsewhere.
A joined prediction or renewal can use four sends in total including work before demand.
Overload can end a read earlier. A scheduled deadline can run late if execution is suspended.

**The mind's events.** For each batch of events that a context commits, the Telemetry Worker
writes one `event.committed` point to `metrics` for each context path and event type
(`core/telemetry-worker/src/event-points.ts`): `blob2` is the path, `blob3` the type, `double1` the
number of events and `double2` the bytes of their payloads as JSON. A call writes at most 200
points. Past that, the quietest types of a path fold into one point with the type `(other)`. Add
events with `sum(double1)`: Analytics Engine keeps a sample of the points, and the sum is already
weighted by each kept point's `sampleInterval` ("Sampling", above). The
two examples ran on 22 Nov 2026 on the kernel's `subscription.delivered` points, whose blobs and
doubles have the same positions.

Events an hour, by type:

```ts
await itx.telemetry.query(
  "SELECT toStartOfHour(timestamp) AS hour, blob3 AS type, sum(double1) AS events, sum(double2) AS bytes FROM metrics WHERE blob1 = 'event.committed' GROUP BY hour, type ORDER BY hour DESC, events DESC",
  { hours: 24 },
);
```

The busiest context paths of the day:

```ts
await itx.telemetry.query(
  "SELECT blob2 AS path, sum(double1) AS events FROM metrics WHERE blob1 = 'event.committed' GROUP BY path ORDER BY events DESC LIMIT 20",
  { hours: 24 },
);
```

### What a page's request waited on: three reads

A host request's own trace ends where the mind's loaded code begins: a loaded Worker's spans are
dropped and Cloudflare's tracing takes no parent ("Custom spans", Limitations). So the code's calls
run in traces of their own, and each of their spans carries the request's trace id as
`iterate.request_trace` (core/itx/src/handoff.ts `withRequestTrace`). From the request's trace id
(the `GET` span of `serviceName` `iterate-iterate-mind` with its `url`):

```ts
// 1. the traces of the calls that the request's loaded code made
await itx.telemetry.query(
  "SELECT traceId, startTime FROM logs.traces WHERE attributes['iterate.request_trace'] = '<the request trace id>' ORDER BY startTime LIMIT 20",
  { hours: 24 },
);
// 2. one such trace's spans: worker-loader.getCode is a load that no isolate held
await itx.telemetry.query(
  "SELECT startTime, durationMs, spanName, attributes['jsrpc.method'] AS method, attributes['modules'] AS modules FROM logs.traces WHERE traceId = '<a trace id of 1>' ORDER BY startTime LIMIT 500",
  { hours: 24 },
);
// 3. the contexts that woke for it, and how long each wake took
await itx.telemetry.query(
  "SELECT timestamp, attributes['path'] AS path, attributes['incarnation'] AS incarnation, attributes['wakeMs'] AS wakeMs, attributes['facetsMs'] AS facetsMs FROM logs.workersLogs WHERE traceId = '<a trace id of 1>' AND attributes['event'] = 'context.woken' LIMIT 50",
  { hours: 24 },
);
```

Compare by `=` alone: a JSON attribute refuses `LIKE` and `position()`.

## The telemetry tables: with a token

`events`, `logs` and `spans` are R2 SQL tables that the stack's streams fill: the mind's own events,
and the logs and spans that Cloudflare's OpenTelemetry export posts to the Telemetry Worker
(`core/telemetry-worker/src/query.ts`, at most 720 hours). Only a stack whose deploy made them
with a telemetry token has them (telemetry mode `minted` or `given`, `core/alchemy/README.md`). A
stack in mode `off`, which is every stack that a deploy makes now, has no tables, no stream and
no export: a query over the tables answers `{ rows: [], sql, notice }`, and the notice names
Cloudflare's own datasets, which every mind reads with no token. Its events are still counted in
`metrics`.

A query that names a column that none of its tables has is refused before it is sent, and the
sentence lists the columns that they have (`COLUMNS` in `query.ts`): `events` has `timestamp`, and
no `createdAt`. A query that R2 SQL itself refuses (HTTP 400) throws `INVALID_INPUT` with a fixed
sentence of our own that says why, when R2 SQL's answer holds a refusal that the Telemetry Worker
knows (`TABLES_REFUSALS` in `rpc.ts`): a column or a function that is not there, a selected column
outside the GROUP BY, a type that does not fit, SQL that R2 SQL does not support or does not read.
Any other refusal says "refused the query" with the status alone. After our sentence come R2 SQL's
own words, "… R2 SQL said: …", on one line and at most 2,000 characters, for a failure that is
not the query's own too: the tables are the stack's own, so the words name nothing that the mind
may not read. They are never logged.

Until 25 Nov 2026 a mind could turn its tables on with a member's token. Such a mind can no longer
read its tables: `itx.config.telemetryQuery` and `itx.telemetry.cut` are gone, and
`itx.telemetry.query` answers the notice. The template's publish hook still removes the rewrite
rule `itx.telemetry.query ⇒ itx.config.telemetryQuery` that such a mind may hold
(`core/configs/default/telemetry-query-rule.ts`), and the stack's next deploy removes the tables
it made, with their streams and bucket (`core/alchemy/src/mind-made-telemetry-tables.ts`).

Neither removes the token. A member does two things:

1. Delete the vault entry: `await itx.secrets.delete("/secrets/cloudflare-telemetry")`. The mind's
   code can then no longer send the token. The token itself stays valid.
2. Delete the token in Cloudflare, on the account's API tokens page (it was named
   "iterate telemetry", unless the member renamed it). This revokes it. The sinks keep their own
   copy of the token, so their writes into the tables stop then.

### Publishing a live measurement

Published config can append an ephemeral `events.iterate.com/metric/measured` event to
the measured context. On commit the host calls its synchronous metrics writer. The
context supplies the path. For example, payload
`{ name: "example.wait_ms", label: "ready", values: [12, 3] }` gives
`blob1 = 'app.example.wait_ms'`, the path in blob2, label in blob3 and numbers in
double1 and double2. Use 1–20 finite numbers in a stable order. Label is optional
and at most 128 characters. Name starts with a lowercase letter and contains at
most 96 lowercase letters, digits, periods, underscores or hyphens. Other events,
including unsigned or durable copies, produce no such point. Use no secret or
message content. Live events expire and Analytics Engine samples and may drop points.

### Delivery across an object reset

A committed event for a durable batch processor leaves a catch-up obligation before the push.
The source clears it when the processor acknowledges the last queued batch. Ephemeral events,
lent callbacks and a wake alone do not create a new obligation. The ordinary successful push
keeps the existing slow threshold. A recovery appears in `subscription.facet_catch_up_ms`.

A processor's script request can survive a reset between enqueue and initial dispatch.
`run.recovered_before_start_ms` records the age in milliseconds and local request offset of
a queued run restored at startup. Join by context and offset to `itx/run-settled` before counting
a success. Recovery requires a pending marker, the same deployment, an unpaused context and
a request at most five seconds old. Starting a run consumes the marker before dispatch.
A restart after that point records an interruption and never repeats the run. The alarm
checks after one second and then every five seconds while execution continues. A version
change ends outstanding runs. No historic requests are enrolled.
