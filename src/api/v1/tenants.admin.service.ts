import type { PrismaClient } from "@/../generated/prisma/client";
import {
  type CreatedInvite,
  createInviteOn,
} from "@/api/features/invitations/invitation.service";
import logger from "@/api/lib/logger";
import basePrisma from "@/api/lib/prisma";
import config from "@/config";
import {
  ConflictError,
  ForbiddenError,
  NotFoundError,
  ProEditionError,
} from "@/lib/errors";
import { isUniqueViolation } from "@/lib/pg-error";
import {
  asPrincipalOn,
  asSuperAdminOn,
  authorize,
  roleAtLeast,
  type TenantContext,
} from "@/lib/tenancy";
import { ensureLedgerSums } from "@/modules/analytics/ledger-sums";
import { auditMutationOn } from "@/modules/audit/service";
import { ensureFlowlogSweep } from "@/modules/flowlog/retention";
import { ensureTenantSweep } from "@/modules/followups/handlers";
import {
  assertTenantCreatable,
  assertTenantUpdatable,
  TENANT_SELECT,
  type TenantCreate,
  type TenantDto,
  type TenantUpdate,
  toDto,
} from "./tenants.service";

function requireTenantManagement(): void {
  if (!config.multiTenantEnabled) throw new ProEditionError();
}

export async function updateTenant(
  ctx: TenantContext,
  id: bigint,
  patch: TenantUpdate,
  base: PrismaClient = basePrisma,
): Promise<TenantDto> {
  requireTenantManagement();
  if (!roleAtLeast(ctx.role, "TENANT_ADMIN")) throw new ForbiddenError();
  authorize(ctx, id);
  const input = assertTenantUpdatable(patch);
  return asPrincipalOn(base, ctx, async (db) => {
    await db.$queryRaw`SELECT id FROM tenants WHERE id = ${id} FOR UPDATE`;
    const before = await db.tenant.findUnique({
      where: { id },
      select: TENANT_SELECT,
    });
    if (!before)
      throw new NotFoundError("Tenant not found", "errors.tenantNotFound");
    if (before.name === input.name) return toDto(before);
    const after = await db.tenant.update({
      where: { id },
      data: { name: input.name },
      select: TENANT_SELECT,
    });
    await auditMutationOn(db, ctx, id, {
      action: "tenant.update",
      target: `tenant:${id}`,
      before: { name: before.name },
      after: { name: after.name },
    });
    return toDto(after);
  });
}

export async function provisionTenant(
  ctx: TenantContext,
  rawInput: TenantCreate,
  adminEmail?: string,
  base: PrismaClient = basePrisma,
): Promise<{ tenant: TenantDto; invite?: CreatedInvite }> {
  requireTenantManagement();
  if (ctx.role !== "SUPER_ADMIN") throw new ForbiddenError();
  const input = assertTenantCreatable({
    ...rawInput,
    name: rawInput.name.trim(),
  });
  const result = await asSuperAdminOn(base, async (db) => {
    let row: Parameters<typeof toDto>[0];
    try {
      row = await db.tenant.create({ data: input, select: TENANT_SELECT });
    } catch (error) {
      if (isUniqueViolation(error)) {
        throw new ConflictError(
          "tenant slug already in use",
          "errors.tenantSlugInUse",
          "slug",
        );
      }
      throw error;
    }
    const invite = adminEmail
      ? await createInviteOn(db, ctx, {
          tenantId: row.id,
          email: adminEmail,
          role: "TENANT_ADMIN",
        })
      : undefined;
    await auditMutationOn(db, ctx, null, {
      action: "tenant.create",
      target: `tenant:${row.id}`,
      after: { name: row.name, slug: row.slug },
    });
    return { row, invite };
  });
  const tenantId = result.row.id;
  await Promise.all(
    [ensureLedgerSums, ensureFlowlogSweep, ensureTenantSweep].map(
      async (arm) => {
        try {
          await arm(tenantId, base);
        } catch (error) {
          logger.warn(
            { tenantId: String(tenantId), job: arm.name, err: error },
            "Could not arm new tenant job",
          );
        }
      },
    ),
  );
  return { tenant: toDto(result.row), invite: result.invite };
}

export async function createTenant(
  ctx: TenantContext,
  input: TenantCreate,
  base?: PrismaClient,
): Promise<TenantDto> {
  return (await provisionTenant(ctx, input, undefined, base)).tenant;
}

export async function deleteTenant(
  _ctx: TenantContext,
  _id: bigint,
  _base?: PrismaClient,
): Promise<void> {
  throw new ProEditionError();
}
