# AstraChat Kanban adapter

- route: oneshot
- route_source: pinned
- status: complete
- date: 2026-12-13
- risk: medium
- goal: let the agent read, move, and update an AstraChat Kanban card through its account API while preserving the existing Fazer Chatwoot fork behavior.
- baseline_revision: 1d4076c9

## Findings

The existing adapter calls Fazer-specific `/kanban/boards` and `/kanban/tasks` endpoints. AstraChat exposes `/kanban/funnels`, `/kanban/cards/for_conversation`, `/kanban/funnels/:id`, and `PATCH /kanban/cards/:id/move`. AstraChat card fields are `custom_name`, `expected_close_on`, `estimated_value`, and stage/funnel IDs. It has no card labels or card custom attributes in the API used here.

## Implementation

1. Detect the API profile from the card lookup endpoint, falling back to embedded Fazer task data only on a 404.
2. Normalize AstraChat cards and funnel stages into the existing Kanban context.
3. Route move/update operations to the selected backend and expose only supported fields/scopes.
4. Keep reset from applying Fazer-only scheduled-date/attribute cleanup to AstraChat cards.
5. Update user-facing tool documentation and perform a static diff review.

## Review notes

The quick review confirmed the reset path exits before Fazer-only cleanup for AstraChat because `kanbanTaskIdForConversation` returns `null` once the AstraChat profile is detected. AstraChat's card endpoint wraps the payload as `{data: card}` and the funnel endpoint as `{data: funnel}` with `stages`, matching the adapter's parser.

No live AstraChat credentials or account fixture are available in this repository. Automated tests were not run. `biome check --write` formatted the four changed TypeScript files. `tsc --noEmit` reports no errors in changed files, but does not pass repository-wide because the generated Prisma client lacks `toolRename` and `tenantBootFix` members used by existing unrelated source/tests.
