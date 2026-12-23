import { describe, expect, it } from "vitest";
import { getRunnerStubInfo } from "../index.js";

describe("runner stub", () => {
  it("exposes package metadata and Wave 1 + Phase 1A/1B state count", () => {
    const info = getRunnerStubInfo();
    expect(info.name).toBe("@shipqueue/runner");
    expect(info.supportedStatusCount).toBe(26);
  });
});
