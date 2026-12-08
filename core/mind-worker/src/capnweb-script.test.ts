import { runInNewContext } from "node:vm";
import { expect, test } from "vitest";
import { capnwebScriptResponse } from "./http.ts";

test("/capnweb.js is a classic script that gives a frame the SDK's Cap'n Web as __capnweb", async () => {
  const answer = await capnwebScriptResponse(new Request("https://iterate.example.com/capnweb.js"));
  expect(answer.headers.get("access-control-allow-origin")).toBe("*");
  const frame: { __capnweb?: Record<string, unknown> } = {};
  runInNewContext(await answer.text(), frame);
  for (const name of ["RpcTarget", "RpcStub", "newMessagePortRpcSession"])
    expect(typeof frame.__capnweb?.[name]).toBe("function");
});
