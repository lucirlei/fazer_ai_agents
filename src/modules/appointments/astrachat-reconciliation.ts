import type { PrismaClient } from "@/../generated/prisma/client";
import logger from "@/api/lib/logger";
import { parseDbId } from "@/lib/db-id";
import { runScopedOn, type TenantContext } from "@/lib/tenancy";
import {
  ASTRACHAT_APPOINTMENTS,
  readAstraChatAppointmentSnapshots,
} from "@/modules/integrations/toolpacks/astrachat-appointments";
import { parseStartMs } from "./context";

const PAGE_SIZE = 40;
const RECENT_START_MS = 30 * 86_400_000;
const BUDGET_MS = 18_000;
const TERMINAL_STATUSES = new Set(["completed", "missed", "cancelled"]);

function instanceIdFrom(config: unknown): bigint | null {
  if (!config || typeof config !== "object" || Array.isArray(config))
    return null;
  const id = (config as Record<string, unknown>).chatwootInstanceId;
  return typeof id === "string" ? parseDbId(id) : null;
}

function remoteAppointmentId(externalId: string): number | null {
  if (!/^[1-9]\d{0,15}$/.test(externalId)) return null;
  const id = Number(externalId);
  return Number.isSafeInteger(id) ? id : null;
}

function loadPage(
  base: PrismaClient,
  tenant: TenantContext,
  cursor: bigint | null,
  now: Date,
) {
  return runScopedOn(base, tenant, async (db) => {
    const integrations = await db.integrationInstance.findMany({
      where: {
        catalogType: ASTRACHAT_APPOINTMENTS,
        enabled: true,
        credentialRef: { not: null },
      },
      orderBy: { id: "asc" },
      select: { credentialRef: true, config: true },
    });
    const credentials = new Map<bigint, string>();
    for (const integration of integrations) {
      const id = instanceIdFrom(integration.config);
      if (id !== null && integration.credentialRef && !credentials.has(id)) {
        credentials.set(id, integration.credentialRef);
      }
    }
    const instances = await db.chatwootInstance.findMany({
      where: { id: { in: [...credentials.keys()] }, disconnectedAt: null },
      select: {
        id: true,
        accountId: true,
        deployment: { select: { baseUrl: true } },
      },
    });
    const connections = new Map(
      instances.map((instance) => [
        `astrachat_${instance.id}`,
        { instance, credentialRef: credentials.get(instance.id) },
      ]),
    );
    const records = await db.appointment.findMany({
      where: {
        provider: { in: [...connections.keys()] },
        cancelledAt: null,
        startAt: { gte: new Date(now.getTime() - RECENT_START_MS) },
        ...(cursor === null ? {} : { id: { gt: cursor } }),
      },
      orderBy: { id: "asc" },
      take: PAGE_SIZE + 1,
      select: {
        id: true,
        externalId: true,
        provider: true,
        threadId: true,
        startAt: true,
        updatedAt: true,
      },
    });
    const page = records.slice(0, PAGE_SIZE);
    const conversations = await db.conversation.findMany({
      where: {
        threadId: { in: [...new Set(page.map((row) => row.threadId))] },
      },
      select: {
        threadId: true,
        chatwootInstanceId: true,
        contact: { select: { chatwootContactId: true } },
      },
    });
    return {
      page,
      connections,
      conversations: new Map(conversations.map((row) => [row.threadId, row])),
      nextCursor:
        records.length > PAGE_SIZE
          ? (page.at(-1)?.id.toString() ?? null)
          : null,
    };
  });
}

// Refresh only existing Agents records. Missing rows can mean permission or visibility changed,
// so only an explicit terminal status clears a local pause. A /reset or a newer local write wins.
export async function reconcileAstraChatAppointments({
  base,
  tenantId,
  cursor,
  signal,
}: {
  base: PrismaClient;
  tenantId: bigint;
  cursor: bigint | null;
  signal?: AbortSignal;
}): Promise<string | null> {
  const budget = AbortSignal.timeout(BUDGET_MS);
  const deadline = signal ? AbortSignal.any([signal, budget]) : budget;
  const now = new Date();
  const tenant: TenantContext = {
    tenantId,
    userId: null,
    role: "TENANT_ADMIN",
  };
  const { page, connections, conversations, nextCursor } = await loadPage(
    base,
    tenant,
    cursor,
    now,
  );
  const groups = new Map<string, typeof page>();
  for (const record of page) {
    const group = groups.get(record.provider);
    if (group) group.push(record);
    else groups.set(record.provider, [record]);
  }

  const providers = [...groups];
  for (let i = 0; i < providers.length && !deadline.aborted; i += 4) {
    await Promise.all(
      providers.slice(i, i + 4).map(async ([provider, records]) => {
        const connection = connections.get(provider);
        if (!connection?.credentialRef) return;
        const { instance, credentialRef } = connection;
        const checked = records.flatMap((record) => {
          const conversation = conversations.get(record.threadId);
          const contactId = conversation?.contact?.chatwootContactId;
          const remoteId = remoteAppointmentId(record.externalId);
          return remoteId &&
            contactId &&
            conversation?.chatwootInstanceId === instance.id
            ? [{ record, remoteId, contactId }]
            : [];
        });
        if (!checked.length) return;

        try {
          const root = instance.deployment.baseUrl.replace(/\/+$/, "");
          const rows = await readAstraChatAppointmentSnapshots(
            credentialRef,
            { base, tenantId, expiresOn: deadline },
            `${root}/api/v1/accounts/${instance.accountId}`,
            checked.map(({ remoteId }) => remoteId),
          );
          const current = new Map(rows.map((row) => [row.id, row]));
          await runScopedOn(base, tenant, async (db) => {
            for (const { record, remoteId, contactId } of checked) {
              if (deadline.aborted) break;
              const remote = current.get(remoteId);
              if (!remote || remote.contact_id !== contactId) continue;
              const startAt = parseStartMs(remote.appointment_at);
              if (!Number.isFinite(startAt)) continue;
              const terminal = TERMINAL_STATUSES.has(remote.status);
              if (!terminal && record.startAt.getTime() === startAt) continue;
              await db.appointment.updateMany({
                where: {
                  id: record.id,
                  updatedAt: record.updatedAt,
                  cancelledAt: null,
                },
                data: terminal
                  ? { cancelledAt: now }
                  : {
                      startAt: new Date(startAt),
                      startIso: remote.appointment_at,
                    },
              });
            }
          });
        } catch {
          logger.warn(
            { tenantId: String(tenantId), instanceId: String(instance.id) },
            "AstraChat appointment reconciliation could not refresh this account",
          );
        }
      }),
    );
  }

  return nextCursor;
}
