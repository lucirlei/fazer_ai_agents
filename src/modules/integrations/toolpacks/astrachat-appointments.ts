import { createHash, randomUUID } from "node:crypto";
import type { StructuredToolInterface } from "@langchain/core/tools";
import { z } from "zod";
import basePrisma from "@/api/lib/prisma";
import { acted, didNothing } from "@/graph/tools/call-scope";
import { failableTool, toolFailure } from "@/graph/tools/failure";
import { fenceReporterOf } from "@/graph/tools/fence-report";
import { markReadOnly } from "@/graph/tools/reads";
import { markSensitiveTool } from "@/graph/tools/sensitive";
import {
  ASTRA_BOOKING_TOOL as ASTRACHAT_BOOK,
  ASTRA_CANCEL_TOOL as ASTRACHAT_CANCEL,
  ASTRA_CONFIRM_TOOL as ASTRACHAT_CONFIRM,
  ASTRA_RESCHEDULE_TOOL as ASTRACHAT_RESCHEDULE,
} from "@/lib/astrachat-appointment-tools";
import { withKeyedQueue } from "@/lib/locks";
import { fetchBounded } from "@/lib/outbound";
import { runScopedOn, type TenantContext } from "@/lib/tenancy";
import { parseStartMs } from "@/modules/appointments/context";
import { assertSafeChatwootUrl } from "@/modules/chatwoot/client";
import { CHATWOOT_AUTH_HEADER } from "@/modules/chatwoot/constants";
import { resolveVaultEntry } from "@/modules/vault/service";
import {
  type IntegrationSelection,
  registerToolpack,
  type ToolpackCtx,
} from "./types";

export const ASTRACHAT_APPOINTMENTS = "ASTRACHAT_APPOINTMENTS";
export const ASTRACHAT_CONFIRMATION = Symbol(
  "astrachatAppointmentConfirmation",
);

const DATE = /^\d{4}-\d{2}-\d{2}$/;
const TIMESTAMP =
  /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/;
const DAY_MS = 86_400_000;
const APPOINTMENT_LIST_LIMIT = 10;
const appointmentChoice = {
  service: z
    .string()
    .trim()
    .min(1)
    .max(255)
    .describe("Exact service name shown by the catalog."),
  practitioner: z
    .string()
    .trim()
    .min(1)
    .max(255)
    .describe("Exact professional name shown by the catalog."),
};
const specs = [
  { name: "astrachat_appointment_catalog", schema: z.object({}) },
  {
    name: "astrachat_appointment_availability",
    schema: z.object({
      ...appointmentChoice,
      date: z
        .string()
        .regex(DATE)
        .describe("Date in the AstraChat agenda timezone, YYYY-MM-DD."),
    }),
  },
  {
    name: ASTRACHAT_BOOK,
    schema: z.object({
      ...appointmentChoice,
      appointmentAt: z
        .string()
        .regex(TIMESTAMP)
        .describe(
          "Exact ISO timestamp with offset from availability, for the date and time the customer confirmed.",
        ),
    }),
    deliversToCustomer: true,
  },
  {
    name: "astrachat_list_my_appointments",
    schema: z.object({
      from: z
        .string()
        .regex(TIMESTAMP)
        .optional()
        .describe(
          "Start of the requested range, with UTC offset. Omit both dates for upcoming appointments.",
        ),
      to: z
        .string()
        .regex(TIMESTAMP)
        .optional()
        .describe(
          "End of the requested range, with UTC offset, up to 31 days from the start.",
        ),
    }),
  },
  {
    name: ASTRACHAT_CANCEL,
    schema: z.object({
      appointmentId: z
        .number()
        .int()
        .positive()
        .max(Number.MAX_SAFE_INTEGER)
        .describe("ID from the customer's appointment list."),
      appointmentAt: z
        .string()
        .regex(TIMESTAMP)
        .describe(
          "Exact timestamp with offset of the appointment the customer confirmed cancelling.",
        ),
      reason: z
        .string()
        .trim()
        .min(1)
        .max(500)
        .optional()
        .describe("Cancellation reason supplied by the customer, if any."),
    }),
    deliversToCustomer: true,
  },
  {
    name: ASTRACHAT_RESCHEDULE,
    schema: z.object({
      appointmentId: z
        .number()
        .int()
        .positive()
        .max(Number.MAX_SAFE_INTEGER)
        .describe("ID from the customer's appointment list."),
      appointmentAt: z
        .string()
        .regex(TIMESTAMP)
        .describe(
          "Current appointment time, exactly as the agenda returned it.",
        ),
      newAppointmentAt: z
        .string()
        .regex(TIMESTAMP)
        .describe(
          "New time with UTC offset from availability, confirmed by the customer.",
        ),
    }),
    deliversToCustomer: true,
  },
  {
    name: ASTRACHAT_CONFIRM,
    schema: z.object({
      appointmentId: z
        .number()
        .int()
        .positive()
        .max(Number.MAX_SAFE_INTEGER)
        .describe("ID from the customer's appointment list."),
      appointmentAt: z
        .string()
        .regex(TIMESTAMP)
        .describe(
          "Exact appointment time with UTC offset that the customer confirmed attending.",
        ),
    }),
    deliversToCustomer: true,
  },
] as const;

const id = z.number().int().positive().max(Number.MAX_SAFE_INTEGER);
const named = z.object({ id, name: z.string(), is_active: z.boolean() });
const professional = named.extend({ service_ids: z.array(id) });
const booking = z.object({
  id,
  patient_id: id,
  practitioner_id: id,
  service_id: id,
  chatwoot_conversation_id: id.nullable(),
  appointment_at: z.string(),
  status: z.string(),
});
const appointmentSummary = booking.extend({
  practitioner_name: z.string().nullable().optional(),
  service_name: z.string().nullable().optional(),
});

class AgendaHttpError extends Error {
  constructor(
    readonly status: number,
    readonly missingContactPhone = false,
  ) {
    super(`AstraChat Atendimentos HTTP ${status}`);
  }
}

function readResponse<T>(schema: z.ZodType<T>, value: unknown): T {
  const result = schema.safeParse(value);
  if (!result.success)
    throw new Error("Formato de resposta da agenda inválido.");
  return result.data;
}

async function agendaClient(
  ref: string,
  ctx: Pick<
    ToolpackCtx,
    "base" | "tenantId" | "assertSafe" | "fetchImpl" | "expiresOn"
  >,
  accountUrl: string,
) {
  const credential = await runScopedOn(
    ctx.base,
    { tenantId: ctx.tenantId, userId: null, role: "TENANT_ADMIN" },
    (db) => resolveVaultEntry(db, ref),
  );
  const base = accountUrl.replace(/\/api\/v1\/accounts\/\d+$/, "");
  if (
    credential.kind !== "chatwoot_api_token" ||
    typeof credential.secret !== "string" ||
    !credential.secret.trim() ||
    credential.baseUrl?.replace(/\/+$/, "") !== base
  ) {
    throw new Error(
      "A credencial da agenda deve pertencer à mesma instalação AstraChat da conversa.",
    );
  }
  const token = credential.secret;
  await (ctx.assertSafe ?? assertSafeChatwootUrl)(base);
  return async (
    path: string,
    write?: {
      payload: Record<string, unknown>;
      key?: string;
      method?: "PATCH";
    },
  ): Promise<unknown> => {
    const { res, body } = await fetchBounded(
      `${accountUrl}/kanban${path}`,
      {
        method: write ? (write.method ?? "POST") : "GET",
        headers: {
          [CHATWOOT_AUTH_HEADER]: token,
          accept: "application/json",
          "content-type": "application/json",
          ...(write?.key ? { "Idempotency-Key": write.key } : {}),
        },
        body: write ? JSON.stringify(write.payload) : undefined,
        signal: ctx.expiresOn,
        redirect: "error",
      },
      { timeoutMs: 8_000, cap: 256_000, fetchImpl: ctx.fetchImpl },
    );
    if (!res.ok) {
      let missingContactPhone = false;
      if (res.status === 422 && body.chars <= body.text.length) {
        try {
          missingContactPhone =
            JSON.parse(body.text)?.code === "missing_contact_phone";
        } catch {
          // The provider may return an error page instead of JSON.
        }
      }
      throw new AgendaHttpError(res.status, missingContactPhone);
    }
    if (body.chars > body.text.length)
      throw new Error("Resposta da agenda excedeu o limite.");
    return readResponse(z.object({ data: z.unknown() }), JSON.parse(body.text))
      .data;
  };
}

export async function readAstraChatAppointmentSnapshots(
  ref: string,
  ctx: Pick<ToolpackCtx, "base" | "tenantId" | "expiresOn">,
  accountUrl: string,
  appointmentIds: readonly number[],
) {
  const query = new URLSearchParams();
  for (const appointmentId of appointmentIds)
    query.append("ids[]", String(appointmentId));
  const request = await agendaClient(ref, ctx, accountUrl);
  return readResponse(
    z.array(
      z.object({
        id,
        contact_id: id.nullable(),
        status: z.enum([
          "scheduled",
          "confirmed",
          "waiting",
          "in_progress",
          "completed",
          "missed",
          "cancelled",
          "rescheduled",
        ]),
        appointment_at: z.string().regex(TIMESTAMP),
      }),
    ),
    await request(`/appointments/reconciliation?${query}`),
  );
}

export async function checkAstraChatAgendaReadAccess(
  ctx: TenantContext,
  instanceId: bigint,
  credentialRef: string,
): Promise<"ok" | "account_unavailable" | "access_denied" | "check_failed"> {
  if (ctx.tenantId === null) return "account_unavailable";
  const instance = await runScopedOn(basePrisma, ctx, (db) =>
    db.chatwootInstance.findFirst({
      where: { id: instanceId, disconnectedAt: null },
      select: { accountId: true, deployment: { select: { baseUrl: true } } },
    }),
  );
  if (!instance) return "account_unavailable";
  const base = instance.deployment.baseUrl.replace(/\/+$/, "");
  try {
    const request = await agendaClient(
      credentialRef,
      { base: basePrisma, tenantId: ctx.tenantId },
      `${base}/api/v1/accounts/${instance.accountId}`,
    );
    readResponse(
      z.array(named),
      await request("/appointment_services?active=true"),
    );
    return "ok";
  } catch (err) {
    if (err instanceof AgendaHttpError && [401, 403].includes(err.status)) {
      return "access_denied";
    }
    return "check_failed";
  }
}

type RequestAgenda = Awaited<ReturnType<typeof agendaClient>>;

async function catalog(request: RequestAgenda) {
  const [services, professionals] = await Promise.all([
    request("/appointment_services?active=true").then((value) =>
      readResponse(z.array(named), value),
    ),
    request("/practitioners?active=true").then((value) =>
      readResponse(z.array(professional), value),
    ),
  ]);
  return {
    services: services.filter((service) => service.is_active),
    professionals: professionals.filter((person) => person.is_active),
  };
}

function findChoice(
  options: Awaited<ReturnType<typeof catalog>>,
  input: { service: string; practitioner: string },
) {
  const sameName = (a: string, b: string) =>
    a.normalize("NFC") === b.normalize("NFC");
  const services = options.services.filter((service) =>
    sameName(service.name, input.service),
  );
  const [service] = services;
  if (!service || services.length !== 1) return null;
  const professionals = options.professionals.filter(
    (person) =>
      sameName(person.name, input.practitioner) &&
      person.service_ids.includes(service.id),
  );
  const [person] = professionals;
  return person && professionals.length === 1 ? { service, person } : null;
}

async function availability(
  request: RequestAgenda,
  service: number,
  person: number,
  date: string,
) {
  const query = new URLSearchParams({
    practitioner_id: String(person),
    service_id: String(service),
    date,
  });
  const slots = readResponse(
    z.array(z.object({ iso: z.string().regex(TIMESTAMP) })),
    await request(`/appointments/availability?${query}`),
  );
  return slots
    .map((slot) => slot.iso)
    .filter((iso) => parseStartMs(iso) > Date.now());
}

async function existingBookings(
  request: RequestAgenda,
  match: {
    patient_id: number;
    practitioner_id: number;
    service_id: number;
    chatwoot_conversation_id: number;
  },
  start: number,
) {
  const records = await patientAppointments(
    request,
    match.patient_id,
    start - 60_000,
    start + 60_000,
  );
  return records.filter(
    (row) =>
      row.practitioner_id === match.practitioner_id &&
      row.service_id === match.service_id &&
      row.chatwoot_conversation_id === match.chatwoot_conversation_id &&
      parseStartMs(row.appointment_at) === start &&
      (row.status === "scheduled" || row.status === "confirmed"),
  );
}

async function patientIdForContact(request: RequestAgenda, contactId: number) {
  const query = new URLSearchParams({ contact_id: String(contactId) });
  const patient = readResponse(
    z.object({ id, chatwoot_contact_id: id }).nullable(),
    await request(`/patients/by_contact?${query}`),
  );
  if (patient && patient.chatwoot_contact_id !== contactId) {
    throw new Error(
      "O paciente retornado não pertence ao contato da conversa.",
    );
  }
  return patient?.id;
}

async function patientAppointments(
  request: RequestAgenda,
  patientId: number,
  from: number,
  to: number,
) {
  const query = new URLSearchParams({
    patient_id: String(patientId),
    from: new Date(from).toISOString(),
    to: new Date(to).toISOString(),
  });
  const records = readResponse(
    z.array(appointmentSummary),
    await request(`/appointments?${query}`),
  );
  if (records.some((row) => row.patient_id !== patientId)) {
    throw new Error("A agenda retornou registros fora do paciente consultado.");
  }
  return records;
}

function buildListTool(
  connect: () => Promise<RequestAgenda>,
  contactId: number,
) {
  return markSensitiveTool(
    markReadOnly(
      failableTool(
        async (input: z.infer<(typeof specs)[3]["schema"]>) => {
          if ((input.from === undefined) !== (input.to === undefined)) {
            return didNothing(
              "Informe início e fim com fuso, ou deixe ambos em branco para consultar os próximos 30 dias.",
            );
          }
          const from =
            input.from === undefined ? Date.now() : parseStartMs(input.from);
          const to =
            input.to === undefined
              ? from + 30 * DAY_MS
              : parseStartMs(input.to);
          if (
            !Number.isFinite(from) ||
            !Number.isFinite(to) ||
            to <= from ||
            to - from > 31 * DAY_MS
          ) {
            return didNothing("Informe um período válido de até 31 dias.");
          }
          try {
            const request = await connect();
            const patientId = await patientIdForContact(request, contactId);
            if (!patientId)
              return didNothing(
                "Não há agendamentos vinculados ao contato desta conversa.",
              );
            const records = (
              await patientAppointments(request, patientId, from, to)
            )
              .filter((row) => {
                const start = parseStartMs(row.appointment_at);
                return start >= from && start <= to;
              })
              .sort(
                (a, b) =>
                  parseStartMs(a.appointment_at) -
                  parseStartMs(b.appointment_at),
              );
            return acted(
              JSON.stringify({
                appointments: records
                  .slice(0, APPOINTMENT_LIST_LIMIT)
                  .map((row) => ({
                    appointmentId: row.id,
                    status: row.status,
                    appointmentAt: row.appointment_at,
                    practitioner: row.practitioner_name,
                    service: row.service_name,
                  })),
                truncated: records.length > APPOINTMENT_LIST_LIMIT,
              }),
            );
          } catch (err) {
            return agendaFailure(err);
          }
        },
        {
          ...specs[3],
          description:
            "Consulte na agenda AstraChat os agendamentos do cliente desta conversa. Por padrão, consulte os próximos 30 dias. Use esta consulta antes de responder sobre o status ou horário de uma reserva. Se houver mais resultados, reduza o intervalo.",
        },
      ),
    ),
  );
}

function agendaFailure(err: unknown) {
  return toolFailure(
    err instanceof AgendaHttpError
      ? `A agenda AstraChat recusou a consulta (HTTP ${err.status}). Encaminhe à equipe se persistir.`
      : "Não foi possível consultar a agenda AstraChat. Confira a configuração e encaminhe à equipe se persistir.",
  );
}

type ContactStatusAction =
  | { kind: "confirm" }
  | {
      kind: "cancel";
      provider: string;
      cancelLocal: NonNullable<ToolpackCtx["cancelAppointment"]>;
    };

function buildStatusTool(
  connect: () => Promise<RequestAgenda>,
  contactId: number,
  action: ContactStatusAction,
) {
  const cancelling = action.kind === "cancel";
  const target = cancelling ? "cancelled" : "confirmed";
  const route = cancelling ? "cancel_for_contact" : "confirm_for_contact";
  const tool = markSensitiveTool(
    failableTool(
      async (input: z.infer<(typeof specs)[4]["schema"]>, config) => {
        const start = parseStartMs(input.appointmentAt);
        if (!Number.isFinite(start))
          return didNothing(
            "Informe o horário exato retornado na consulta do agendamento.",
          );

        const path = `/appointments/${input.appointmentId}`;
        try {
          const request = await connect();
          const patientId = await patientIdForContact(request, contactId);
          if (!patientId)
            return didNothing("Não há um paciente vinculado a este contato.");

          const matches = (row: z.infer<typeof booking>) =>
            row.id === input.appointmentId &&
            row.patient_id === patientId &&
            parseStartMs(row.appointment_at) === start;
          const read = async () => readResponse(booking, await request(path));
          const before = await read();
          if (!matches(before))
            return didNothing(
              "A reserva não corresponde ao paciente e ao horário consultados. Consulte os agendamentos do cliente novamente.",
            );

          if (!cancelling && start <= Date.now()) {
            return didNothing(
              "Somente atendimentos futuros podem ter a presença confirmada pelo agente.",
            );
          }
          if (before.status !== target) {
            if (
              start <= Date.now() ||
              !["scheduled", "confirmed"].includes(before.status)
            ) {
              return didNothing(
                "O estado atual do atendimento não permite essa alteração pelo agente.",
              );
            }
            let confirmed = false;
            try {
              const updated = readResponse(
                booking,
                await request(`${path}/${route}`, {
                  method: "PATCH",
                  payload: {
                    contact_id: contactId,
                    expected_start: input.appointmentAt,
                    ...(cancelling && input.reason
                      ? { cancel_reason: input.reason }
                      : {}),
                  },
                }),
              );
              confirmed = updated.status === target && matches(updated);
            } catch (err) {
              if (err instanceof AgendaHttpError) {
                if (err.status === 409)
                  return didNothing(
                    "O horário ou status mudou. Consulte a agenda e confirme o atendimento novamente.",
                  );
                if (err.status === 422)
                  return didNothing(
                    cancelling
                      ? "O AstraChat recusou o cancelamento. Confira o motivo exigido ou encaminhe à equipe."
                      : "O AstraChat recusou a confirmação. Consulte o agendamento novamente.",
                  );
                if ([401, 403, 404].includes(err.status))
                  return agendaFailure(err);
              }
            }
            if (!confirmed) {
              const after = await read().catch(() => null);
              if (after?.status !== target || !matches(after)) {
                return toolFailure(
                  "Não foi possível verificar o resultado da alteração. Encaminhe à equipe para conferir a agenda antes de tentar novamente.",
                );
              }
            }
          }

          fenceReporterOf(config)?.({ committed: true });
          if (action.kind === "cancel") {
            await action.cancelLocal(String(input.appointmentId), {
              provider: action.provider,
              tool: ASTRACHAT_CANCEL,
              sensitive: true,
            });
          }
          return acted(
            JSON.stringify({
              appointmentId: input.appointmentId,
              status: target,
              appointmentAt: input.appointmentAt,
            }),
          );
        } catch (err) {
          return agendaFailure(err);
        }
      },
      {
        ...(cancelling ? specs[4] : specs[6]),
        description: cancelling
          ? "Cancele somente depois de o cliente confirmar qual dos seus agendamentos quer cancelar. Consulte a agenda primeiro e envie o ID e o horário exato dessa reserva. Use somente o motivo que o cliente fornecer."
          : "Confirme presença somente quando o cliente disser que comparecerá a um agendamento futuro específico. Consulte os agendamentos primeiro. Envie o ID e o horário exato do atendimento confirmado.",
      },
    ),
  );
  Object.defineProperty(tool, ASTRACHAT_CONFIRMATION, { value: true });
  return tool;
}

function buildRescheduleTool(
  connect: () => Promise<RequestAgenda>,
  contactId: number,
  provider: string,
  record: NonNullable<ToolpackCtx["appointmentBooked"]>,
) {
  const tool = markSensitiveTool(
    failableTool(
      async (input: z.infer<(typeof specs)[5]["schema"]>, config) => {
        const oldStart = parseStartMs(input.appointmentAt);
        const newStart = parseStartMs(input.newAppointmentAt);
        if (
          !Number.isFinite(oldStart) ||
          !Number.isFinite(newStart) ||
          newStart <= Date.now() ||
          oldStart === newStart
        ) {
          return didNothing(
            "Escolha um novo horário futuro retornado pela consulta de disponibilidade.",
          );
        }

        const path = `/appointments/${input.appointmentId}`;
        try {
          const request = await connect();
          const patientId = await patientIdForContact(request, contactId);
          if (!patientId)
            return didNothing("Não há um paciente vinculado a este contato.");

          const read = async () =>
            readResponse(appointmentSummary, await request(path));
          const before = await read();
          const owned = (row: z.infer<typeof booking>) =>
            row.id === input.appointmentId && row.patient_id === patientId;
          const currentStart = parseStartMs(before.appointment_at);
          if (
            !owned(before) ||
            (currentStart !== oldStart && currentStart !== newStart)
          ) {
            return didNothing(
              "O paciente ou horário já mudou. Consulte os agendamentos do cliente novamente.",
            );
          }
          if (!["scheduled", "confirmed"].includes(before.status)) {
            return didNothing(
              "O atendimento não está em um estado que permita remarcação pelo agente.",
            );
          }

          const matchesTarget = (row: z.infer<typeof booking>) =>
            owned(row) &&
            row.service_id === before.service_id &&
            row.practitioner_id === before.practitioner_id &&
            parseStartMs(row.appointment_at) === newStart &&
            ["scheduled", "confirmed"].includes(row.status);
          let result: z.infer<typeof appointmentSummary> | null = null;
          try {
            result = readResponse(
              appointmentSummary,
              await request(`${path}/reschedule_for_contact`, {
                method: "PATCH",
                payload: {
                  contact_id: contactId,
                  expected_start: input.appointmentAt,
                  appointment_at: input.newAppointmentAt,
                },
              }),
            );
          } catch (err) {
            if (err instanceof AgendaHttpError) {
              if (err.status === 409)
                return didNothing(
                  "O horário ou status da reserva mudou. Consulte a agenda e confirme o atendimento novamente.",
                );
              if (err.status === 422)
                return didNothing(
                  "O novo horário não está disponível. Consulte outras opções e confirme com o cliente.",
                );
              if ([401, 403, 404].includes(err.status))
                return agendaFailure(err);
            }
          }
          if (!result || !matchesTarget(result))
            result = await read().catch(() => null);
          if (!result || !matchesTarget(result)) {
            return toolFailure(
              "A remarcação não pôde ser confirmada. Encaminhe à equipe para verificar a agenda antes de tentar novamente.",
            );
          }

          fenceReporterOf(config)?.({ committed: true });
          await record({
            eventId: String(result.id),
            provider,
            tool: ASTRACHAT_RESCHEDULE,
            sensitive: true,
            startISO: input.newAppointmentAt,
            credentialRef: null,
            reminders: null,
            summary: result.service_name ?? before.service_name ?? null,
            calendarLabel: null,
          });
          return acted(
            JSON.stringify({
              appointmentId: result.id,
              status: result.status,
              appointmentAt: input.newAppointmentAt,
              service: result.service_name,
              practitioner: result.practitioner_name,
            }),
          );
        } catch (err) {
          return agendaFailure(err);
        }
      },
      {
        ...specs[5],
        description:
          "Remarque uma reserva futura do próprio cliente com o mesmo serviço e profissional. Consulte a reserva e os horários disponíveis. Peça ao cliente que confirme explicitamente a reserva atual e o novo horário antes de alterar.",
      },
    ),
  );
  Object.defineProperty(tool, ASTRACHAT_CONFIRMATION, { value: true });
  return tool;
}

function build(
  selection: IntegrationSelection,
  ctx: ToolpackCtx,
): StructuredToolInterface[] {
  const chatwoot = ctx.chatwoot;
  const ref = selection.credentialRef;
  const instanceId = chatwoot?.instanceId;
  if (
    !chatwoot ||
    instanceId == null ||
    selection.config.chatwootInstanceId !== String(instanceId) ||
    !ref
  ) {
    return [];
  }
  const connect = () => agendaClient(ref, ctx, chatwoot.client.accountApiUrl);
  const catalogTool = markReadOnly(
    failableTool(
      async () => {
        try {
          const { services, professionals } = await catalog(await connect());
          return acted(
            JSON.stringify(
              services.map((service) => ({
                service: service.name,
                practitioners: professionals
                  .filter((person) => person.service_ids.includes(service.id))
                  .map((person) => person.name),
              })),
            ),
          );
        } catch (err) {
          return agendaFailure(err);
        }
      },
      {
        ...specs[0],
        description:
          "Liste os serviços e profissionais disponíveis na agenda AstraChat.",
      },
    ),
  );

  const availabilityTool = markReadOnly(
    failableTool(
      async (input: z.infer<(typeof specs)[1]["schema"]>) => {
        if (!Number.isFinite(parseStartMs(input.date)))
          return didNothing("Informe uma data válida.");
        try {
          const request = await connect();
          const choice = findChoice(await catalog(request), input);
          if (!choice)
            return didNothing(
              "Consulte o catálogo e escolha um serviço e um profissional sem ambiguidade.",
            );
          const slots = await availability(
            request,
            choice.service.id,
            choice.person.id,
            input.date,
          );
          return acted(
            JSON.stringify({
              service: choice.service.name,
              practitioner: choice.person.name,
              slots,
            }),
          );
        } catch (err) {
          return agendaFailure(err);
        }
      },
      {
        ...specs[1],
        description:
          "Consulte horários futuros. Mostre ao cliente o horário local e guarde o timestamp com offset para agendar.",
      },
    ),
  );

  const tools = [catalogTool, availabilityTool];
  const { contactId, conversationId } = chatwoot;
  if (contactId) tools.push(buildListTool(connect, contactId));
  if (contactId && !ctx.muted && !chatwoot.client.muted) {
    tools.push(buildStatusTool(connect, contactId, { kind: "confirm" }));
    if (ctx.cancelAppointment) {
      tools.push(
        buildStatusTool(connect, contactId, {
          kind: "cancel",
          provider: `astrachat_${instanceId}`,
          cancelLocal: ctx.cancelAppointment,
        }),
      );
    }
  }
  if (
    ctx.muted ||
    chatwoot.client.muted ||
    !contactId ||
    !ctx.appointmentBooked
  ) {
    return tools.filter((tool) => selection.enabledTools.includes(tool.name));
  }
  const record = ctx.appointmentBooked;
  tools.push(
    buildRescheduleTool(connect, contactId, `astrachat_${instanceId}`, record),
  );
  const unresolvedWrites = new Set<string>();
  const bookTool = markSensitiveTool(
    failableTool(
      async (input: z.infer<(typeof specs)[2]["schema"]>, config) => {
        const start = parseStartMs(input.appointmentAt);
        if (!Number.isFinite(start) || start <= Date.now())
          return didNothing("Escolha um horário futuro retornado pela agenda.");

        try {
          const request = await connect();
          const choice = findChoice(await catalog(request), input);
          if (!choice)
            return didNothing(
              "O serviço e o profissional não formam uma opção ativa e única.",
            );
          const match = {
            service_id: choice.service.id,
            practitioner_id: choice.person.id,
            chatwoot_conversation_id: conversationId,
          };
          const readPatientId = () => patientIdForContact(request, contactId);
          const lookupBooking = async () => {
            const patientId = await readPatientId();
            return patientId
              ? existingBookings(
                  request,
                  { ...match, patient_id: patientId },
                  start,
                )
              : [];
          };
          const uncertain = () =>
            toolFailure(
              `Não foi possível confirmar se a reserva foi gravada. Encaminhe à equipe e inclua no contexto interno a conversa #${conversationId}, o serviço ${choice.service.name}, o profissional ${choice.person.name} e o horário ${input.appointmentAt}. Peça que verifiquem a agenda antes de qualquer nova reserva.`,
            );
          return await withKeyedQueue(
            `astrachat-appointment:${ctx.tenantId}:${instanceId}:${choice.person.id}`,
            async () => {
              const writeKey = `${contactId}:${choice.service.id}:${choice.person.id}:${start}`;
              const previous = await lookupBooking();
              if (previous.length > 1) return uncertain();
              let confirmed = previous[0];
              if (!confirmed) {
                if (unresolvedWrites.has(writeKey)) return uncertain();
                const slots = await availability(
                  request,
                  choice.service.id,
                  choice.person.id,
                  input.appointmentAt.slice(0, 10),
                );
                const slot = slots.find((iso) => iso === input.appointmentAt);
                if (!slot)
                  return didNothing(
                    "O horário não está mais disponível. Consulte novos horários e confirme com o cliente.",
                  );
                try {
                  const key = createHash("sha256")
                    .update(
                      JSON.stringify([
                        instanceId.toString(),
                        chatwoot.messageId ??
                          config?.toolCall?.id ??
                          randomUUID(),
                        match,
                        start,
                      ]),
                    )
                    .digest("hex");
                  const created = readResponse(
                    booking,
                    await request("/appointments", {
                      key,
                      payload: {
                        ...match,
                        appointment_at: slot,
                        status: "scheduled",
                      },
                    }),
                  );
                  if (
                    created.patient_id ===
                      (await readPatientId().catch(() => undefined)) &&
                    created.practitioner_id === match.practitioner_id &&
                    created.service_id === match.service_id &&
                    created.chatwoot_conversation_id === conversationId &&
                    parseStartMs(created.appointment_at) === start &&
                    (created.status === "scheduled" ||
                      created.status === "confirmed")
                  )
                    confirmed = created;
                } catch (err) {
                  if (err instanceof AgendaHttpError && err.status === 422) {
                    if (err.missingContactPhone) {
                      return didNothing(
                        "O contato está sem telefone. Encaminhe à equipe para completar o cadastro.",
                      );
                    }
                    return didNothing(
                      "O AstraChat recusou a reserva. Consulte a disponibilidade e encaminhe à equipe se persistir.",
                    );
                  }
                  if (
                    err instanceof AgendaHttpError &&
                    [401, 403, 404].includes(err.status)
                  ) {
                    return agendaFailure(err);
                  }
                }
                if (!confirmed) {
                  const found = await lookupBooking().catch(() => []);
                  const [recovered] = found;
                  if (!recovered || found.length !== 1) {
                    unresolvedWrites.add(writeKey);
                    return uncertain();
                  }
                  confirmed = recovered;
                }
              }
              fenceReporterOf(config)?.({ committed: true });
              await record({
                eventId: String(confirmed.id),
                provider: `astrachat_${instanceId}`,
                tool: ASTRACHAT_BOOK,
                sensitive: true,
                startISO: input.appointmentAt,
                credentialRef: null,
                reminders: null,
                summary: choice.service.name,
                calendarLabel: null,
              });
              return acted(
                JSON.stringify({
                  appointmentId: confirmed.id,
                  status: confirmed.status,
                  service: choice.service.name,
                  practitioner: choice.person.name,
                  appointmentAt: input.appointmentAt,
                }),
              );
            },
          );
        } catch (err) {
          return agendaFailure(err);
        }
      },
      {
        ...specs[2],
        description:
          "Reserve somente depois de o cliente confirmar serviço, profissional, data e hora. Use o horário com offset retornado pela consulta. Se a gravação ficar incerta, encaminhe à equipe antes de tentar novamente.",
      },
    ),
  );
  Object.defineProperty(bookTool, ASTRACHAT_CONFIRMATION, { value: true });
  return [...tools, bookTool].filter((tool) =>
    selection.enabledTools.includes(tool.name),
  );
}

registerToolpack({
  catalogType: ASTRACHAT_APPOINTMENTS,
  toolSpecs: specs,
  build,
});
