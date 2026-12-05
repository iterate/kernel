import { expect, test } from "vitest";
import { SANDBOX_JOB_ENDED_PATH, SANDBOX_JOB_OUTPUT_PATH } from "./contract.ts";
import { endedJobOf, jobOutputOf } from "./egress.ts";

const HOST = "mind.example.com";

test.for([
  {
    name: "a job's own request names its job",
    method: "POST",
    url: `http://${HOST}${SANDBOX_JOB_ENDED_PATH}?job=12`,
    job: "12",
  },
  {
    name: "a request to another host is not a job's",
    method: "POST",
    url: `http://example.org${SANDBOX_JOB_ENDED_PATH}?job=12`,
    job: null,
  },
  {
    name: "a request to another path is not a job's",
    method: "POST",
    url: `http://${HOST}/api/itx?job=12`,
    job: null,
  },
  {
    name: "a read of the path is not a job's",
    method: "GET",
    url: `http://${HOST}${SANDBOX_JOB_ENDED_PATH}?job=12`,
    job: null,
  },
])("$name", ({ method, url, job }) => {
  expect(endedJobOf(new Request(url, { method }), HOST)).toBe(job);
});

test("a job's output names its job, and is no end", () => {
  const output = new Request(`http://${HOST}${SANDBOX_JOB_OUTPUT_PATH}?job=12`, { method: "POST" });
  const read = new Request(`http://${HOST}${SANDBOX_JOB_OUTPUT_PATH}?job=12`);
  expect({
    output: jobOutputOf(output, HOST),
    ended: endedJobOf(output, HOST),
    read: jobOutputOf(read, HOST),
  }).toEqual({ output: "12", ended: null, read: null });
});
