# AstraChat Kanban estimated value

- route: oneshot
- route_source: pinned
- status: complete
- date: 2026-12-13
- risk: low
- goal: expose AstraChat's `estimated_value` card field through the existing native card update tool.
- baseline_revision: 2b98d72aca5fe3ddea5fea475f875521c0509226

## Implementation

The AstraChat card update maps the optional nonnegative `estimatedValue` input to flat `estimated_value`. The field is offered only for the AstraChat backend; the Fazer task API and its tool schema are unchanged. Updated the AstraChat configuration prompt to use native move/update tools for linked cards and reserve HTTP tools for card operations the adapter does not expose.

## Verification

Biome and `git diff --check` pass. Repository-wide TypeScript checking remains blocked by unrelated generated Prisma client errors (`toolRename`, `tenantBootFix`). No tests were run.
