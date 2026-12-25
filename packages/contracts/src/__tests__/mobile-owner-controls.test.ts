import { describe, expect, it } from "vitest";
import { toPublicExternalGateDto } from "../index.js";
import { SecretRedactor } from "../secret-redactor.js";

describe("Mobile owner controls contracts (PublicExternalGateDto & redaction)", () => {
  it("serializes external_gates with resolution_note and redacts secrets in label and resolution_note", () => {
    const redactor = new SecretRedactor(["custom_gate_secret_99"]);
    const now = new Date("2026-12-24T12:00:00.000Z");

    const satisfiedDto = toPublicExternalGateDto(
      {
        id: "11111111-1111-4111-8111-111111111111",
        packageId: "22222222-2222-4222-8222-222222222222",
        label: "Configure webhook api_token=supersecretvalue123",
        status: "satisfied",
        satisfiedBy: "telegram:42",
        satisfiedAt: now,
        resolutionNote: "Use endpoint https://api.acme.example/hook with custom_gate_secret_99",
        createdAt: now
      },
      redactor
    );

    expect(satisfiedDto).toEqual({
      id: "11111111-1111-4111-8111-111111111111",
      package_id: "22222222-2222-4222-8222-222222222222",
      label: "Configure webhook api_token=[REDACTED]",
      description: null,
      default_decision: null,
      options: [],
      status: "satisfied",
      satisfied_by: "telegram:42",
      satisfied_at: "2026-12-24T12:00:00.000Z",
      resolution_note: "Use endpoint https://api.acme.example/hook with [REDACTED]",
      created_at: "2026-12-24T12:00:00.000Z"
    });

    const pendingDto = toPublicExternalGateDto(
      {
        id: "33333333-3333-4333-8333-333333333333",
        package_id: "22222222-2222-4222-8222-222222222222",
        label: "Confirm DNS cutover",
        status: "pending",
        satisfied_by: null,
        satisfied_at: null,
        resolution_note: null,
        created_at: "2026-12-24T12:00:00.000Z"
      },
      redactor
    );

    expect(pendingDto.resolution_note).toBeNull();
    expect(pendingDto.status).toBe("pending");
  });
});
