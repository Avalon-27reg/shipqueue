import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  importPackagesPayloadSchema,
  SecretRedactor,
  toPublicExternalGateDto
} from "../index.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

describe("Human gate guidance contracts & audit prompt rules", () => {
  it("1. accepts both legacy string external_gates and structured gate specs with strict bounds", () => {
    const parsed = importPackagesPayloadSchema.safeParse({
      project_slug: "acme-portal",
      packages: [
        {
          key: "pkg-01",
          title: "Billing limits",
          plan_path: "plans/pkg-01.md",
          depends_on: [],
          external_gates: [
            "Confirm production webhook domain",
            {
              label: "Выбрать поведение при превышении лимита заявок",
              description: "Влияет на то, сможет ли клиент отправить заявку сверх тарифа.",
              default_decision: "Мягкий лимит: принимать заявку и помечать превышение",
              options: [
                "Мягкий лимит: принимать заявку и помечать превышение",
                "Жёсткий лимит: блокировать отправку с подсказкой об апгрейде",
                "Только уведомление менеджеру без ограничений"
              ]
            }
          ]
        }
      ]
    });

    expect(parsed.success).toBe(true);
    if (!parsed.success) return;
    const gates = parsed.data.packages[0]!.external_gates;
    expect(gates).toHaveLength(2);
    expect(gates[0]).toBe("Confirm production webhook domain");
    expect(gates[1]).toEqual({
      label: "Выбрать поведение при превышении лимита заявок",
      description: "Влияет на то, сможет ли клиент отправить заявку сверх тарифа.",
      default_decision: "Мягкий лимит: принимать заявку и помечать превышение",
      options: [
        "Мягкий лимит: принимать заявку и помечать превышение",
        "Жёсткий лимит: блокировать отправку с подсказкой об апгрейде",
        "Только уведомление менеджеру без ограничений"
      ]
    });

    // Rejects >6 options and unknown keys (.strict())
    const tooManyOptions = importPackagesPayloadSchema.safeParse({
      project_slug: "acme-portal",
      packages: [
        {
          key: "pkg-02",
          title: "Too many options",
          plan_path: "plans/pkg-02.md",
          external_gates: [
            {
              label: "Pick one",
              options: ["1", "2", "3", "4", "5", "6", "7"]
            }
          ]
        }
      ]
    });
    expect(tooManyOptions.success).toBe(false);

    const extraKey = importPackagesPayloadSchema.safeParse({
      project_slug: "acme-portal",
      packages: [
        {
          key: "pkg-03",
          title: "Unknown key",
          plan_path: "plans/pkg-03.md",
          external_gates: [
            {
              label: "Pick one",
              unknown_field: "nope"
            }
          ]
        }
      ]
    });
    expect(extraKey.success).toBe(false);
  });

  it("2. serializes description, default_decision, and options in toPublicExternalGateDto with SecretRedactor", () => {
    const redactor = new SecretRedactor(["custom_secret_abc123"]);
    const now = new Date("2026-12-25T01:00:00.000Z");

    const dto = toPublicExternalGateDto(
      {
        id: "11111111-1111-4111-8111-111111111111",
        packageId: "22222222-2222-4222-8222-222222222222",
        label: "Выберите провайдера уведомлений",
        description: "Нужно для отправки чеков, тест api_token=topsecret99999",
        defaultDecision: "Использовать почтовый шлюз с custom_secret_abc123",
        optionsJson: [
          "Почтовый шлюз (рекомендуется)",
          "Резервный шлюз key=custom_secret_abc123"
        ],
        status: "pending",
        satisfiedBy: null,
        satisfiedAt: null,
        resolutionNote: null,
        createdAt: now
      },
      redactor
    );

    expect(dto).toEqual({
      id: "11111111-1111-4111-8111-111111111111",
      package_id: "22222222-2222-4222-8222-222222222222",
      label: "Выберите провайдера уведомлений",
      description: "Нужно для отправки чеков, тест api_token=[REDACTED]",
      default_decision: "Использовать почтовый шлюз с [REDACTED]",
      options: [
        "Почтовый шлюз (рекомендуется)",
        "Резервный шлюз key=[REDACTED]"
      ],
      status: "pending",
      satisfied_by: null,
      satisfied_at: null,
      resolution_note: null,
      created_at: "2026-12-25T01:00:00.000Z"
    });
  });

  it("3. requires plain owner-friendly open_questions with 2-3 options and default recommendation in prompts/audit.md", () => {
    const promptPath = path.resolve(__dirname, "../../prompts/audit.md");
    const content = fs.readFileSync(promptPath, "utf8");
    expect(content).toContain("needs_owner_input");
    expect(content).toMatch(/2-3/);
    expect(content.toLowerCase()).toContain("default");
    expect(content.toLowerCase()).toContain("jargon");
  });
});
