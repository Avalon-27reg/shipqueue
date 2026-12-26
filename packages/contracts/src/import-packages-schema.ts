import { z } from "zod";
import { validatePackageDag } from "./dag.js";

export function isSafeRelativeRepoPath(raw: string): boolean {
  if (
    !raw ||
    raw.includes("\0") ||
    raw.startsWith("/") ||
    raw.endsWith("/") ||
    raw.includes("\\")
  ) {
    return false;
  }
  const segments = raw.split("/");
  if (segments.some((seg) => seg.length === 0 || seg === "..")) {
    return false;
  }
  const effectiveSegments = segments.filter((seg) => seg !== ".");
  return effectiveSegments.length > 0;
}

export const safeRelativeRepoPathSchema = z
  .string()
  .trim()
  .min(1)
  .refine(
    isSafeRelativeRepoPath,
    "Path must be a safe relative repository path without leading '/', '\\', null bytes, or '..' segments"
  );

export const externalGateSpecSchema = z
  .object({
    label: z.string().trim().min(1).max(500),
    description: z.string().trim().max(2000).nullable().optional(),
    default_decision: z.string().trim().max(2000).nullable().optional(),
    options: z.array(z.string().trim().min(1).max(500)).max(6).default([])
  })
  .strict();

export const importExternalGateItemSchema = z.union([
  z.string().trim().min(1),
  externalGateSpecSchema
]);

export const importPackageItemSchema = z
  .object({
    key: z
      .string()
      .trim()
      .min(1)
      .regex(/^[A-Za-z0-9._-]+$/, "Package key must contain only letters, digits, ., _, -"),
    title: z.string().trim().min(1),
    outcome_summary: z.string().trim().max(2000).nullable().optional(),
    plan_path: safeRelativeRepoPathSchema,
    audit_path: safeRelativeRepoPathSchema.optional(),
    priority_score: z.number().int().default(0),
    depends_on: z.array(z.string().trim().min(1)).default([]),
    external_gates: z.array(importExternalGateItemSchema).default([]),
    destructive_gate: z.boolean().default(false),
    public_title: z.string().trim().min(1).max(160).optional(),
    public_summary: z.string().trim().max(1000).optional()
  })
  .strict();

export const importPackagesPayloadSchema = z
  .object({
    project_slug: z
      .string()
      .trim()
      .min(1)
      .regex(/^[a-z0-9-]+$/, "project_slug must be lowercase alphanumeric with hyphens"),
    preserve_existing_priority: z.boolean().optional(),
    packages: z.array(importPackageItemSchema).min(1)
  })
  .strict()
  .superRefine((data, ctx) => {
    const seen = new Set<string>();
    for (let i = 0; i < data.packages.length; i += 1) {
      const pkg = data.packages[i];
      if (!pkg) continue;
      if (seen.has(pkg.key)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["packages", i, "key"],
          message: `Duplicate package key: ${pkg.key}`
        });
      }
      seen.add(pkg.key);
    }
  });

export const importPackagesFileSchema = importPackagesPayloadSchema.superRefine((data, ctx) => {
  const dagResult = validatePackageDag(
    data.packages.map((p) => ({ key: p.key, depends_on: p.depends_on }))
  );
  if (!dagResult.ok) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ["packages"],
      message: `${dagResult.code}: ${dagResult.message}`
    });
  }
});

export type ExternalGateSpec = z.infer<typeof externalGateSpecSchema>;
export type ImportExternalGateItem = z.infer<typeof importExternalGateItemSchema>;
export type ImportPackageItem = z.infer<typeof importPackageItemSchema>;
export type ImportPackagesPayload = z.infer<typeof importPackagesPayloadSchema>;
export type ImportPackagesFile = z.infer<typeof importPackagesFileSchema>;
