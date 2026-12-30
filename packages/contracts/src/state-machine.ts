import { z } from "zod";

export const PACKAGE_RUN_STATUSES = [
  "DRAFT",
  "QUEUED",
  "AUDITING",
  "AWAITING_OWNER_INPUT",
  "EXECUTING",
  "VERIFYING",
  "PREMERGE",
  "READY_FOR_STAGING",
  "STAGING",
  "AWAITING_ACCEPTANCE",
  "REVISION_QUEUED",
  "AWAITING_OWNER_MIGRATION",
  "SHIPPING",
  "SHIPPED",
  "PAUSED",
  "PAUSED_BUDGET",
  "PAUSED_RECOVERY",
  "CONFLICT_BLOCKED",
  "NEEDS_RESCOPE",
  "SHIP_LOCK_BUSY",
  "DEPLOY_UNKNOWN",
  "BLOCKED",
  "FAILED",
  "CANCELLED",
  "WAITING_QUOTA",
  "WAITING_SCOPE"
] as const;

export type PackageRunStatus = (typeof PACKAGE_RUN_STATUSES)[number];

export const packageRunStatusSchema = z.enum(PACKAGE_RUN_STATUSES);

export const ALLOWED_TRANSITIONS: Record<PackageRunStatus, readonly PackageRunStatus[]> = {
  DRAFT: ["QUEUED", "CANCELLED"],
  QUEUED: ["AUDITING", "PAUSED", "CANCELLED"],
  AUDITING: [
    "AWAITING_OWNER_INPUT",
    "EXECUTING",
    "WAITING_QUOTA",
    "WAITING_SCOPE",
    "PAUSED",
    "PAUSED_BUDGET",
    "PAUSED_RECOVERY",
    "BLOCKED",
    "FAILED",
    "CANCELLED"
  ],
  AWAITING_OWNER_INPUT: ["AUDITING", "PAUSED", "CANCELLED"],
  EXECUTING: [
    "VERIFYING",
    "WAITING_QUOTA",
    "WAITING_SCOPE",
    "PAUSED",
    "PAUSED_BUDGET",
    "PAUSED_RECOVERY",
    "CONFLICT_BLOCKED",
    "NEEDS_RESCOPE",
    "BLOCKED",
    "FAILED",
    "CANCELLED"
  ],
  VERIFYING: [
    "PREMERGE",
    "EXECUTING",
    "WAITING_QUOTA",
    "WAITING_SCOPE",
    "CONFLICT_BLOCKED",
    "PAUSED",
    "PAUSED_BUDGET",
    "PAUSED_RECOVERY",
    "BLOCKED",
    "FAILED",
    "CANCELLED"
  ],
  PREMERGE: [
    "READY_FOR_STAGING",
    "STAGING",
    "WAITING_QUOTA",
    "WAITING_SCOPE",
    "PAUSED",
    "PAUSED_BUDGET",
    "PAUSED_RECOVERY",
    "BLOCKED",
    "FAILED",
    "CANCELLED"
  ],
  READY_FOR_STAGING: ["STAGING", "PAUSED", "BLOCKED", "CANCELLED"],
  STAGING: [
    "AWAITING_ACCEPTANCE",
    "REVISION_QUEUED",
    "PAUSED",
    "PAUSED_RECOVERY",
    "BLOCKED",
    "FAILED",
    "CANCELLED"
  ],
  AWAITING_ACCEPTANCE: [
    "REVISION_QUEUED",
    "AWAITING_OWNER_MIGRATION",
    "SHIPPING",
    "CONFLICT_BLOCKED",
    "PAUSED",
    "NEEDS_RESCOPE",
    "CANCELLED"
  ],
  REVISION_QUEUED: ["EXECUTING", "NEEDS_RESCOPE", "PAUSED", "CANCELLED"],
  AWAITING_OWNER_MIGRATION: ["SHIPPING", "BLOCKED", "FAILED", "CANCELLED"],
  SHIPPING: [
    "SHIPPED",
    "DEPLOY_UNKNOWN",
    "SHIP_LOCK_BUSY",
    "CONFLICT_BLOCKED",
    "AWAITING_OWNER_MIGRATION",
    "REVISION_QUEUED",
    "BLOCKED",
    "VERIFYING",
    "FAILED"
  ],
  SHIPPED: [],
  PAUSED: [
    "QUEUED",
    "AUDITING",
    "AWAITING_OWNER_INPUT",
    "EXECUTING",
    "VERIFYING",
    "PREMERGE",
    "READY_FOR_STAGING",
    "STAGING",
    "AWAITING_ACCEPTANCE",
    "REVISION_QUEUED",
    "CANCELLED"
  ],
  PAUSED_BUDGET: ["AUDITING", "EXECUTING", "VERIFYING", "PREMERGE", "CANCELLED"],
  PAUSED_RECOVERY: ["AUDITING", "EXECUTING", "VERIFYING", "PREMERGE", "STAGING", "CANCELLED"],
  CONFLICT_BLOCKED: [
    "AUDITING",
    "EXECUTING",
    "VERIFYING",
    "PREMERGE",
    "READY_FOR_STAGING",
    "AWAITING_ACCEPTANCE",
    "NEEDS_RESCOPE",
    "CANCELLED"
  ],
  NEEDS_RESCOPE: ["QUEUED", "CANCELLED"],
  SHIP_LOCK_BUSY: ["SHIPPING", "AWAITING_ACCEPTANCE", "CANCELLED"],
  DEPLOY_UNKNOWN: ["SHIPPED", "FAILED", "BLOCKED", "CANCELLED"],
  BLOCKED: [
    "AUDITING",
    "EXECUTING",
    "VERIFYING",
    "PREMERGE",
    "READY_FOR_STAGING",
    "STAGING",
    "AWAITING_ACCEPTANCE",
    "SHIPPING",
    "NEEDS_RESCOPE",
    "CANCELLED"
  ],
  FAILED: ["QUEUED", "NEEDS_RESCOPE", "CANCELLED"],
  CANCELLED: [],
  WAITING_QUOTA: [
    "AUDITING",
    "EXECUTING",
    "VERIFYING",
    "PREMERGE",
    "CONFLICT_BLOCKED",
    "PAUSED",
    "CANCELLED"
  ],
  WAITING_SCOPE: ["AUDITING", "EXECUTING", "CONFLICT_BLOCKED", "PAUSED", "CANCELLED"]
};

export const TERMINAL_OR_INACTIVE_FOR_PACKAGE: readonly PackageRunStatus[] = [
  "SHIPPED",
  "FAILED",
  "BLOCKED",
  "PAUSED",
  "CANCELLED",
  "NEEDS_RESCOPE"
];

export const SHIPPING_LOCK_STATES: readonly PackageRunStatus[] = [
  "SHIPPING",
  "AWAITING_OWNER_MIGRATION",
  "DEPLOY_UNKNOWN",
  "SHIP_LOCK_BUSY"
];

export const WORKING_STATES_FOR_RECOVERY: readonly PackageRunStatus[] = [
  "AUDITING",
  "EXECUTING",
  "VERIFYING",
  "PREMERGE",
  "STAGING"
];

export const STAGING_LOCK_RELEASE_STATES: readonly PackageRunStatus[] = [
  "SHIPPED",
  "CANCELLED",
  "BLOCKED",
  "CONFLICT_BLOCKED",
  "FAILED",
  "NEEDS_RESCOPE"
];

const terminalOrInactiveSet = new Set<PackageRunStatus>(TERMINAL_OR_INACTIVE_FOR_PACKAGE);
const shippingLockSet = new Set<PackageRunStatus>(SHIPPING_LOCK_STATES);
const workingRecoverySet = new Set<PackageRunStatus>(WORKING_STATES_FOR_RECOVERY);
const stagingReleaseSet = new Set<PackageRunStatus>(STAGING_LOCK_RELEASE_STATES);

export function canTransition(from: PackageRunStatus, to: PackageRunStatus): boolean {
  return ALLOWED_TRANSITIONS[from].includes(to);
}

export function isTerminalOrInactiveForPackage(status: PackageRunStatus): boolean {
  return terminalOrInactiveSet.has(status);
}

export function isShippingLockState(status: PackageRunStatus): boolean {
  return shippingLockSet.has(status);
}

export function isWorkingStateForRecovery(status: PackageRunStatus): boolean {
  return workingRecoverySet.has(status);
}

export function isStagingLockReleasedOnTransition(status: PackageRunStatus): boolean {
  return stagingReleaseSet.has(status);
}
