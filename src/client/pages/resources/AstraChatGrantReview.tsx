import { useCallback, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { Link } from "react-router";
import {
  Badge,
  Button,
  DataBoundary,
  Modal,
  ModalCancelButton,
  type ModalController,
} from "@/client/components";
import { api } from "@/client/lib/api";
import { toolpackToolMeta } from "@/client/lib/toolpackTools";

type Target = { id: string; name: string };
type Endpoint = ReturnType<
  typeof api.api.v1.integrations.instances
>["appointment-write-grants"];
type Review = NonNullable<Awaited<ReturnType<Endpoint["get"]>>["data"]>;

export function AstraChatGrantReview({
  modal,
}: {
  modal: ModalController<Target>;
}) {
  const { t } = useTranslation();
  const target = modal.payload;
  return (
    <Modal
      modal={modal}
      size="lg"
      title={t(
        "integrations.astrachat.grantReview.title",
        "Appointment write permissions",
      )}
      description={target?.name}
      footer={
        <ModalCancelButton>{t("common.close", "Close")}</ModalCancelButton>
      }
    >
      {modal.isOpen && target && <GrantList key={target.id} id={target.id} />}
    </Modal>
  );
}

function GrantList({ id }: { id: string }) {
  const { t } = useTranslation();
  const [review, setReview] = useState<Review>();
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(false);
  const request = useRef<AbortController | null>(null);

  const load = useCallback(
    async (after?: string) => {
      request.current?.abort();
      const controller = new AbortController();
      request.current = controller;
      setLoading(true);
      setError(false);
      try {
        const result = await api.api.v1.integrations
          .instances({ id })
          ["appointment-write-grants"].get({
            query: after ? { after } : {},
            fetch: { signal: controller.signal },
          });
        if (controller.signal.aborted) return;
        const data = result.data;
        if (result.error || !data) {
          setError(true);
          return;
        }
        setReview((current) =>
          after && current
            ? { ...data, grants: [...current.grants, ...data.grants] }
            : data,
        );
      } catch {
        if (!controller.signal.aborted) setError(true);
      } finally {
        if (!controller.signal.aborted) setLoading(false);
      }
    },
    [id],
  );

  // The list is mounted per integration and per modal opening.
  useEffect(() => {
    void load();
    return () => request.current?.abort();
  }, [load]);

  const nextCursor = review?.nextCursor;
  return (
    <div className="flex flex-col gap-3">
      {review && !review.integrationEnabled && (
        <p className="text-text-muted text-sm">
          {t(
            "integrations.astrachat.grantReview.integrationDisabled",
            "This integration is disabled. Its saved permissions are shown below.",
          )}
        </p>
      )}
      <DataBoundary
        loading={loading && !review}
        error={error && !review}
        onRetry={() => void load()}
        isEmpty={review?.grants.length === 0}
        empty={
          <p className="text-text-muted p-4 text-sm">
            {t(
              "integrations.astrachat.grantReview.empty",
              "No agents have saved write permissions for this integration.",
            )}
          </p>
        }
      >
        <ul className="border-border divide-border divide-y rounded-md border">
          {review?.grants.map((grant) => (
            <li key={grant.agentId} className="flex flex-col gap-2 p-3">
              <div className="flex flex-wrap items-center gap-2">
                <Link
                  to={`/agents/${grant.agentId}/tools`}
                  className="text-text-primary font-medium break-all underline underline-offset-2"
                >
                  {grant.agentName}
                </Link>
                {!grant.agentEnabled && (
                  <Badge variant="secondary">
                    {t("common.disabled", "Disabled")}
                  </Badge>
                )}
                {grant.agentMode === "test" && (
                  <Badge variant="info">
                    {t("testMode.badge.agent", "Test mode")}
                  </Badge>
                )}
              </div>
              <div className="flex flex-wrap gap-1">
                {grant.tools.map((tool) => (
                  <Badge key={tool} variant="secondary">
                    {toolpackToolMeta(tool, t).label}
                  </Badge>
                ))}
              </div>
            </li>
          ))}
        </ul>
      </DataBoundary>
      {nextCursor && (
        <div className="flex flex-wrap items-center gap-2">
          {error && (
            <p className="text-error text-sm" role="alert">
              {t(
                "integrations.astrachat.grantReview.pageError",
                "Could not load more permissions.",
              )}
            </p>
          )}
          <Button
            variant="secondary"
            size="sm"
            disabled={loading}
            onClick={() => void load(nextCursor)}
          >
            {loading
              ? t("common.loading", "Loading…")
              : error
                ? t("common.retry", "Retry")
                : t("integrations.astrachat.grantReview.loadMore", "Load more")}
          </Button>
        </div>
      )}
    </div>
  );
}
