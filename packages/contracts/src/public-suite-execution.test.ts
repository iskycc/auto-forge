import { describe, expect, it } from "vitest";
import {
  changePublicSuiteEnvironmentSchema,
  terminatePublicSuiteExecutionSchema,
  publicSuiteViewSchema,
  startPublicSuiteExecutionSchema,
} from "./public-suite-execution";

const requestKey = "019aa000-0000-7000-8000-000000000001";

describe("public task execution environment", () => {
  it("validates shared edits without accepting client-supplied attribution", () => {
    expect(changePublicSuiteEnvironmentSchema.parse({ revision: 0, addresses: null })).toEqual({
      revision: 0,
      addresses: null,
    });
    for (const input of [
      { revision: -1, addresses: null },
      { revision: 0, addresses: [] },
      { revision: 0, addresses: ["bad"] },
      { revision: 0, addresses: null, modifiedBy: "forged" },
    ])
      expect(changePublicSuiteEnvironmentSchema.safeParse(input).success).toBe(false);
    expect(publicSuiteViewSchema.shape.environment.parse(undefined)).toMatchObject({
      revision: 0,
      change: null,
    });
  });
  it("accepts typed termination confirmation without trusting client attribution", () => {
    expect(terminatePublicSuiteExecutionSchema.parse({})).toEqual({});
    expect(
      terminatePublicSuiteExecutionSchema.parse({
        confirmation: { initiatorUsername: " starter ", environmentAddresses: ["10.0.0.1"] },
      }),
    ).toMatchObject({ confirmation: { initiatorUsername: "starter" } });
    for (const input of [
      { actor: { id: "forged" } },
      { confirmation: { initiatorUsername: "", environmentAddresses: [] } },
      {
        confirmation: {
          initiatorUsername: "starter",
          environmentAddresses: Array.from({ length: 129 }, () => "10.0.0.1"),
        },
      },
    ])
      expect(terminatePublicSuiteExecutionSchema.safeParse(input).success).toBe(false);
  });
  it("keeps saved task defaults when no override is provided", () => {
    expect(startPublicSuiteExecutionSchema.parse({ requestKey })).toEqual({
      requestKey,
      delaySeconds: 0,
    });
  });
  it("accepts environment addresses and one-time concurrency for delayed execution", () => {
    expect(
      startPublicSuiteExecutionSchema.parse({
        requestKey,
        delaySeconds: 60,
        environmentAddresses: [" 10.0.0.1 ", "2001:db8::1"],
        concurrency: 40,
      }),
    ).toMatchObject({ environmentAddresses: ["10.0.0.1", "2001:db8::1"], concurrency: 40 });
  });
  it.for([
    [],
    [""],
    ["example.com"],
    ["10.0.0.1", "10.0.0.1"],
    ["2001:db8::A", "2001:db8::a"],
    Array.from({ length: 129 }, (_, index) => `10.0.0.${index + 1}`),
  ])("rejects empty, invalid, repeated or oversized address lists: %j", (environmentAddresses) => {
    expect(
      startPublicSuiteExecutionSchema.safeParse({ requestKey, environmentAddresses }).success,
    ).toBe(false);
  });
  it("continues rejecting unrelated policy overrides", () => {
    expect(startPublicSuiteExecutionSchema.safeParse({ requestKey, retryLimit: 2 }).success).toBe(
      false,
    );
  });
});
