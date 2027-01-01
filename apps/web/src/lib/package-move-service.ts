import crypto from "node:crypto";
import { asc, desc, eq, inArray, sql } from "drizzle-orm";
import {
  canTransition,
  parseOpenPhases,
  toPublicPackageDto,
  type PackageRunStatus,
  type PublicPackageDto
} from "@shipqueue/contracts";
import { packages, projects, runs, type ShipQueueDb } from "@shipqueue/db";
import { z } from "zod";
import { getWebSecretRedactor } from "./auth";
import { decideRun } from "./cli-service";

export const kanbanColumnIdSchema = z.enum([
  "queue",
  "audit",
  "work",
  "verify",
  "stage",
  "shipped",
  "attention"
]);

export type KanbanColumnId = z.infer<typeof kanbanColumnIdSchema>;

export const adminPackageMoveSchema = z.discriminatedUnion("action", [
  z
    .object({
      action: z.literal("reorder"),
      package_id: z.string().uuid(),
      position: z.enum(["max", "top10", "up", "down", "bottom"]).optional(),
      ordered_package_ids: z.array(z.string().uuid()).min(1).max(500).optional()
    })
    .strict(),
  z
    .object({
      action: z.literal("move_column"),
      package_id: z.string().uuid(),
      target_column: kanbanColumnIdSchema
    })
    .strict(),
  z
    .object({
      action: z.literal("update_summary"),
      package_id: z.string().uuid(),
      outcome_summary: z.string().trim().max(2000).nullable()
    })
    .strict()
]);

export type AdminPackageMoveInput = z.infer<typeof adminPackageMoveSchema>;

const RESUMABLE_RUN_STATUSES = new Set<PackageRunStatus>([
  "PAUSED",
  "PAUSED_BUDGET",
  "PAUSED_RECOVERY",
  "BLOCKED",
  "CONFLICT_BLOCKED",
  "SHIP_LOCK_BUSY"
]);

const TERMINAL_OR_INACTIVE_RUN_STATUSES = new Set<PackageRunStatus>([
  "SHIPPED",
  "CANCELLED",
  "FAILED"
]);

export async function moveAdminPackage(
  db: ShipQueueDb,
  input: AdminPackageMoveInput
): Promise<
  | {
      ok: true;
      data: {
        ok: true;
        package: PublicPackageDto;
        message: string;
      };
    }
  | {
      ok: false;
      status: number;
      body: { code: string; error: string };
    }
> {
  const now = new Date();
  const redactor = getWebSecretRedactor();

  if (input.action === "update_summary") {
    const cleaned =
      input.outcome_summary === null || input.outcome_summary.trim().length === 0
        ? null
        : redactor.redactString(input.outcome_summary.trim());

    const [updated] = await db
      .update(packages)
      .set({
        outcomeSummary: cleaned,
        updatedAt: now
      })
      .where(eq(packages.id, input.package_id))
      .returning();

    if (!updated) {
      return {
        ok: false,
        status: 404,
        body: { code: "PACKAGE_NOT_FOUND", error: "План не найден" }
      };
    }

    return {
      ok: true,
      data: {
        ok: true,
        package: toPublicPackageDto(updated as unknown as Record<string, unknown>),
        message: "Итоговое описание плана обновлено"
      }
    };
  }

  if (input.action === "reorder") {
    return db.transaction(async (tx) => {
      const [target] = await tx
        .select()
        .from(packages)
        .where(eq(packages.id, input.package_id))
        .for("update");

      if (!target) {
        return {
          ok: false as const,
          status: 404,
          body: { code: "PACKAGE_NOT_FOUND", error: "План не найден" }
        };
      }

      if (input.ordered_package_ids && input.ordered_package_ids.length > 0) {
        const uniqueIds = Array.from(new Set(input.ordered_package_ids));
        const rows = await tx
          .select()
          .from(packages)
          .where(inArray(packages.id, uniqueIds))
          .for("update");

        const rowById = new Map(rows.map((r) => [r.id, r]));
        const validIds = uniqueIds.filter((id) => rowById.has(id));
        if (validIds.length === 0) {
          return {
            ok: false as const,
            status: 400,
            body: { code: "EMPTY_REORDER_SET", error: "Список планов для перестановки пуст" }
          };
        }

        const existingMax = rows.reduce((acc, r) => Math.max(acc, r.priorityScore), 0);
        const anchorTop = Math.max(existingMax, validIds.length * 10);

        let updatedTarget = target;
        for (let idx = 0; idx < validIds.length; idx += 1) {
          const id = validIds[idx]!;
          const nextScore = anchorTop - idx * 10;
          const [upd] = await tx
            .update(packages)
            .set({ priorityScore: nextScore, updatedAt: now })
            .where(eq(packages.id, id))
            .returning();
          if (upd && upd.id === target.id) {
            updatedTarget = upd;
          }
        }

        return {
          ok: true as const,
          data: {
            ok: true as const,
            package: toPublicPackageDto(updatedTarget as unknown as Record<string, unknown>),
            message: "Порядок планов обновлён"
          }
        };
      }

      const allActive = await tx
        .select()
        .from(packages)
        .where(sql`${packages.status} NOT IN ('SHIPPED', 'CANCELLED')`)
        .orderBy(desc(packages.priorityScore), asc(packages.createdAt), asc(packages.key))
        .for("update");

      const maxRow = await tx
        .select({
          maxPrio: sql<number>`COALESCE(MAX(${packages.priorityScore}), 0)`,
          minPrio: sql<number>`COALESCE(MIN(${packages.priorityScore}), 0)`
        })
        .from(packages);
      const maxPrio = Number(maxRow[0]?.maxPrio ?? 0);
      const minPrio = Number(maxRow[0]?.minPrio ?? 0);

      const pos = input.position ?? "max";
      let nextPriority = target.priorityScore;

      if (pos === "max") {
        nextPriority = Math.max(maxPrio + 100, 100);
      } else if (pos === "bottom") {
        nextPriority = minPrio - 20;
      } else if (pos === "top10") {
        if (allActive.length < 10) {
          nextPriority = Math.max(maxPrio + 50, 100);
        } else {
          // Shift items #1..#9 up by +20 so target cleanly takes slot #10 above #11
          const top9 = allActive.slice(0, 9).filter((p) => p.id !== target.id);
          const tenth = allActive[9]!;
          for (const item of top9) {
            await tx
              .update(packages)
              .set({ priorityScore: item.priorityScore + 20, updatedAt: now })
              .where(eq(packages.id, item.id));
          }
          nextPriority = tenth.priorityScore + 10;
        }
      } else if (pos === "up" || pos === "down") {
        const orderedIds = allActive.some((p) => p.id === target.id)
          ? allActive.map((p) => p.id)
          : [...allActive.map((p) => p.id), target.id];
        const curIdx = orderedIds.indexOf(target.id);
        const swapIdx = pos === "up" ? Math.max(0, curIdx - 1) : Math.min(orderedIds.length - 1, curIdx + 1);

        if (swapIdx !== curIdx) {
          const copy = [...orderedIds];
          const [moved] = copy.splice(curIdx, 1);
          copy.splice(swapIdx, 0, moved!);

          const topAnchor = Math.max(
            allActive[0]?.priorityScore ?? target.priorityScore,
            copy.length * 10
          );
          let updatedTarget = target;
          for (let i = 0; i < copy.length; i += 1) {
            const id = copy[i]!;
            const score = topAnchor - i * 10;
            const [upd] = await tx
              .update(packages)
              .set({ priorityScore: score, updatedAt: now })
              .where(eq(packages.id, id))
              .returning();
            if (upd && upd.id === target.id) {
              updatedTarget = upd;
            }
          }
          return {
            ok: true as const,
            data: {
              ok: true as const,
              package: toPublicPackageDto(updatedTarget as unknown as Record<string, unknown>),
              message: pos === "up" ? "План поднят выше в очереди" : "План опущен ниже в очереди"
            }
          };
        }
      }

      const [updated] = await tx
        .update(packages)
        .set({ priorityScore: nextPriority, updatedAt: now })
        .where(eq(packages.id, target.id))
        .returning();

      return {
        ok: true as const,
        data: {
          ok: true as const,
          package: toPublicPackageDto((updated ?? target) as unknown as Record<string, unknown>),
          message:
            pos === "max"
              ? "Плану выставлен максимальный приоритет"
              : pos === "top10"
                ? "План перенесён на главный Канбан (Топ-10)"
                : "Приоритет плана обновлён"
        }
      };
    });
  }

  // action === "move_column"
  const [pkg] = await db.select().from(packages).where(eq(packages.id, input.package_id)).limit(1);
  if (!pkg) {
    return {
      ok: false,
      status: 404,
      body: { code: "PACKAGE_NOT_FOUND", error: "План не найден" }
    };
  }

  const [latestRun] = await db
    .select()
    .from(runs)
    .where(eq(runs.packageId, pkg.id))
    .orderBy(desc(runs.attemptNo), desc(runs.createdAt))
    .limit(1);

  const activeRun =
    latestRun && !TERMINAL_OR_INACTIVE_RUN_STATUSES.has(latestRun.status) ? latestRun : null;

  if (input.target_column === "attention") {
    if (activeRun) {
      if (!canTransition(activeRun.status, "PAUSED")) {
        return {
          ok: false,
          status: 409,
          body: {
            code: "PAUSE_NOT_ALLOWED",
            error: "Этот запуск сейчас нельзя поставить на паузу из текущей стадии"
          }
        };
      }
      const res = await decideRun(db, {
        run_id: activeRun.id,
        action: "pause",
        idempotency_key: `kanban-pause-${activeRun.id}-${crypto.randomUUID()}`,
        actor: "owner:admin",
        source: "web_kanban"
      }, "owner:admin");
      if (!res.ok) {
        return {
          ok: false,
          status: res.status,
          body: {
            code: String(res.body.code ?? "DECIDE_FAILED"),
            error: String(res.body.error ?? "Не удалось поставить запуск на паузу")
          }
        };
      }
      const [freshPkg] = await db.select().from(packages).where(eq(packages.id, pkg.id)).limit(1);
      return {
        ok: true,
        data: {
          ok: true,
          package: toPublicPackageDto((freshPkg ?? pkg) as unknown as Record<string, unknown>),
          message: "План переведён на паузу"
        }
      };
    }

    if (pkg.status === "SHIPPED") {
      return {
        ok: false,
        status: 409,
        body: {
          code: "ALREADY_SHIPPED",
          error: "Выкаченный в прод план нельзя вернуть в колонку паузы"
        }
      };
    }

    const [pausedPkg] = await db
      .update(packages)
      .set({ status: "PAUSED", updatedAt: now })
      .where(eq(packages.id, pkg.id))
      .returning();

    return {
      ok: true,
      data: {
        ok: true,
        package: toPublicPackageDto((pausedPkg ?? pkg) as unknown as Record<string, unknown>),
        message: "План отложен на паузу и не будет взят раннером до возврата в очередь"
      }
    };
  }

  if (input.target_column === "queue" || input.target_column === "work") {
    if (
      activeRun &&
      !RESUMABLE_RUN_STATUSES.has(activeRun.status) &&
      activeRun.status !== "NEEDS_RESCOPE"
    ) {
      return {
        ok: false,
        status: 409,
        body: {
          code: "RUN_ALREADY_ACTIVE",
          error: "План уже выполняется конвейером"
        }
      };
    }

    if (!activeRun && latestRun?.status !== "FAILED" && pkg.status === "SHIPPED") {
      return {
        ok: false,
        status: 409,
        body: {
          code: "ALREADY_SHIPPED",
          error: "План уже выкачен в прод"
        }
      };
    }

    const [project] = await db
      .select({ queueMode: projects.queueMode })
      .from(projects)
      .where(eq(projects.id, pkg.projectId))
      .limit(1);

    let nextPlanPath = pkg.planPath;
    if (
      project?.queueMode === "runner" &&
      (pkg.planPath.startsWith("manual://") || pkg.planPath.startsWith("inline://"))
    ) {
      if (parseOpenPhases(pkg.inlinePlanMd ?? "").length < 1) {
        return {
          ok: false,
          status: 409,
          body: {
            code: "PLAN_HAS_NO_OPEN_PHASES",
            error:
              "Для постановки в очередь раннера в плане должна быть хотя бы одна открытая фаза (- [ ])"
          }
        };
      }
      if (pkg.planPath.startsWith("manual://")) {
        nextPlanPath = `inline://${pkg.key}.md`;
      }
    }

    if (activeRun) {
      if (nextPlanPath !== pkg.planPath) {
        await db
          .update(packages)
          .set({ planPath: nextPlanPath, updatedAt: now })
          .where(eq(packages.id, pkg.id));
      }
      if (RESUMABLE_RUN_STATUSES.has(activeRun.status)) {
        const res = await decideRun(db, {
          run_id: activeRun.id,
          action: "resume",
          idempotency_key: `kanban-resume-${activeRun.id}-${crypto.randomUUID()}`,
          actor: "owner:admin",
          source: "web_kanban"
        }, "owner:admin");
        if (!res.ok) {
          return {
            ok: false,
            status: res.status,
            body: {
              code: String(res.body.code ?? "DECIDE_FAILED"),
              error: String(res.body.error ?? "Не удалось возобновить запуск")
            }
          };
        }
        const [freshPkg] = await db.select().from(packages).where(eq(packages.id, pkg.id)).limit(1);
        return {
          ok: true,
          data: {
            ok: true,
            package: toPublicPackageDto((freshPkg ?? pkg) as unknown as Record<string, unknown>),
            message: "Запуск плана возобновлён"
          }
        };
      }
      if (activeRun.status === "NEEDS_RESCOPE") {
        const res = await decideRun(db, {
          run_id: activeRun.id,
          action: "rescope_restart",
          idempotency_key: `kanban-rescope-${activeRun.id}-${crypto.randomUUID()}`,
          actor: "owner:admin",
          source: "web_kanban"
        }, "owner:admin");
        if (!res.ok) {
          return {
            ok: false,
            status: res.status,
            body: {
              code: String(res.body.code ?? "DECIDE_FAILED"),
              error: String(res.body.error ?? "Не удалось перезапустить аудит плана")
            }
          };
        }
        const [freshPkg] = await db.select().from(packages).where(eq(packages.id, pkg.id)).limit(1);
        return {
          ok: true,
          data: {
            ok: true,
            package: toPublicPackageDto((freshPkg ?? pkg) as unknown as Record<string, unknown>),
            message: "План возвращён в очередь на переаудит"
          }
        };
      }
    }

    if (latestRun?.status === "FAILED") {
      if (nextPlanPath !== pkg.planPath) {
        await db
          .update(packages)
          .set({ planPath: nextPlanPath, updatedAt: now })
          .where(eq(packages.id, pkg.id));
      }
      const res = await decideRun(db, {
        run_id: latestRun.id,
        action: "retry",
        idempotency_key: `kanban-retry-${latestRun.id}-${crypto.randomUUID()}`,
        actor: "owner:admin",
        source: "web_kanban"
      }, "owner:admin");
      if (!res.ok) {
        return {
          ok: false,
          status: res.status,
          body: {
            code: String(res.body.code ?? "DECIDE_FAILED"),
            error: String(res.body.error ?? "Не удалось перезапустить план")
          }
        };
      }
      const [freshPkg] = await db.select().from(packages).where(eq(packages.id, pkg.id)).limit(1);
      return {
        ok: true,
        data: {
          ok: true,
          package: toPublicPackageDto((freshPkg ?? pkg) as unknown as Record<string, unknown>),
          message: "План отправлен на повторный запуск"
        }
      };
    }

    let nextPrio = pkg.priorityScore;
    if (input.target_column === "work") {
      const [maxRow] = await db
        .select({ maxPrio: sql<number>`COALESCE(MAX(${packages.priorityScore}), 0)` })
        .from(packages);
      nextPrio = Math.max(Number(maxRow?.maxPrio ?? 0) + 100, 100);
    }

    const [queuedPkg] = await db
      .update(packages)
      .set({
        status: "QUEUED",
        planPath: nextPlanPath,
        priorityScore: nextPrio,
        updatedAt: now
      })
      .where(eq(packages.id, pkg.id))
      .returning();

    return {
      ok: true,
      data: {
        ok: true,
        package: toPublicPackageDto((queuedPkg ?? pkg) as unknown as Record<string, unknown>),
        message:
          input.target_column === "work"
            ? "План поставлен первым в очередь на запуск свободным слотом раннера"
            : "План возвращён в активную очередь"
      }
    };
  }

  if (input.target_column === "shipped") {
    if (activeRun && activeRun.status === "AWAITING_ACCEPTANCE") {
      if (pkg.destructiveGate) {
        return {
          ok: false,
          status: 409,
          body: {
            code: "DESTRUCTIVE_CONFIRM_REQUIRED",
            error:
              "У плана включён ручной защитный гейт: откройте карточку и подтвердите выкат двухшаговой кнопкой"
          }
        };
      }
      const res = await decideRun(db, {
        run_id: activeRun.id,
        action: "ship",
        expected_commit_sha: activeRun.headCommitSha,
        idempotency_key: `kanban-ship-${activeRun.id}-${crypto.randomUUID()}`,
        actor: "owner:admin",
        source: "web_kanban"
      }, "owner:admin");
      if (!res.ok) {
        return {
          ok: false,
          status: res.status,
          body: {
            code: String(res.body.code ?? "SHIP_NOT_READY"),
            error: String(res.body.error ?? "Не удалось отправить план в прод")
          }
        };
      }
      const [freshPkg] = await db.select().from(packages).where(eq(packages.id, pkg.id)).limit(1);
      return {
        ok: true,
        data: {
          ok: true,
          package: toPublicPackageDto((freshPkg ?? pkg) as unknown as Record<string, unknown>),
          message: "План отправлен на выкат в прод"
        }
      };
    }

    return {
      ok: false,
      status: 409,
      body: {
        code: "COLUMN_TRANSITION_NOT_ALLOWED",
        error:
          "В колонку «В проде» можно перетащить только проверенный на стенде план в статусе «На приёмке»"
      }
    };
  }

  return {
    ok: false,
    status: 409,
    body: {
      code: "AUTOMATED_STAGE_COLUMN",
      error: "В эту колонку конвейер переводит план автоматически по ходу выполнения и проверок"
    }
  };
}
