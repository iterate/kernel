import assert from "node:assert/strict";
import { test } from "node:test";
import { telemetryWorkerConfigOf } from "./config.ts";

void test("the stack's variables become the Worker's settings, and a binding beside them is not read", () => {
  const config = telemetryWorkerConfigOf({ ...stackVariables(), METRICS: {} });
  assert.equal(config.controlPlaneHostname, "iterate.example.com");
  assert.equal(config.telemetryBucketName, "iterate-example-com-telemetry");
  assert.deepEqual(config.workerNamesThatQueriesReadWhole, [
    "iterate-example-com-mind",
    "iterate-example-com-boundary",
  ]);
  assert.equal(config.eventsWriterName, "iterate-example-com-mind");
  assert.equal(config.otlpSecret?.exposeSecret(), "the-otlp-secret");
  assert.equal(config.catalogToken?.exposeSecret(), "the-catalog-token");
});

void test("no secret prints", () => {
  const printed = JSON.stringify(telemetryWorkerConfigOf(stackVariables()));
  for (const secret of ["the-otlp-secret", "the-catalog-token"])
    assert.equal(printed.includes(secret), false);
});

void test("a stack with no telemetry tables gives no otlpSecret, catalogToken or bucket name", () => {
  const {
    ITERATE__OTLP_SECRET: _,
    ITERATE__CATALOG_TOKEN: _catalog,
    ...noSecrets
  } = stackVariables();
  const { telemetryBucketName: _bucket, ...fields } = JSON.parse(noSecrets.ITERATE);
  const config = telemetryWorkerConfigOf({ ITERATE: JSON.stringify(fields) });
  assert.equal(config.otlpSecret, undefined);
  assert.equal(config.catalogToken, undefined);
  assert.equal(config.telemetryBucketName, undefined);
  assert.equal(config.metricsDatasetName, "iterate_example_com_metrics");
});

void test("one env is parsed once", () => {
  const env = stackVariables();
  assert.equal(telemetryWorkerConfigOf(env), telemetryWorkerConfigOf(env));
});

function stackVariables() {
  return {
    ITERATE: JSON.stringify({
      mindId: "a".repeat(64),
      controlPlaneHostname: "iterate.example.com",
      zones: ["example.com"],
      ownerEmails: ["ada@example.org"],
      topology: "full-cloudflare",
      accountId: "the-account-id",
      telemetryBucketName: "iterate-example-com-telemetry",
      metricsDatasetName: "iterate_example_com_metrics",
      workerNamesThatQueriesReadWhole: ["iterate-example-com-mind", "iterate-example-com-boundary"],
      workerNamesWhoseLogsQueriesRead: [
        "iterate-example-com-mind",
        "iterate-example-com-boundary",
        "iterate-example-com-auth",
        "iterate-example-com-secrets",
        "iterate-example-com-telemetry",
      ],
      eventsWriterName: "iterate-example-com-mind",
      cloudflareEventsQueueName: "iterate-example-com-cloudflare-events",
    }),
    ITERATE__OTLP_SECRET: "the-otlp-secret",
    ITERATE__CATALOG_TOKEN: "the-catalog-token",
  };
}
