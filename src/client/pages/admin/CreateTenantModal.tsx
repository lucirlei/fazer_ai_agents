import { type FormEvent, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import {
  Button,
  FormField,
  Input,
  Modal,
  useModalController,
} from "@/client/components";
import { notifyTenantsChanged } from "@/client/lib/activeTenant";
import { api } from "@/client/lib/api";
import { apiErrorMessage } from "@/client/lib/apiError";

export function CreateTenantModal({
  openFromLink,
  clearLink,
  onCreated,
}: {
  openFromLink: boolean;
  clearLink: () => void;
  onCreated: () => Promise<void>;
}) {
  const { t } = useTranslation();
  const [error, setError] = useState("");
  const [inviteUrl, setInviteUrl] = useState("");
  const [busy, setBusy] = useState(false);
  const form = useRef<HTMLFormElement>(null);
  const pending = useRef(false);
  const modal = useModalController({
    onOpen: () => {
      form.current?.reset();
      setError("");
      setInviteUrl("");
    },
    onClose: () => {
      setInviteUrl("");
      if (openFromLink) clearLink();
    },
  });
  const { open } = modal;
  useEffect(() => {
    if (openFromLink) open();
  }, [openFromLink, open]);

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (pending.current) return;
    const fields = new FormData(event.currentTarget);
    pending.current = true;
    setBusy(true);
    setError("");
    try {
      const { data, error } = await api.api.v1.tenants.post({
        name: String(fields.get("name") ?? "").trim(),
        slug: String(fields.get("slug") ?? "").trim(),
        adminEmail: String(fields.get("adminEmail") ?? "").trim(),
      });
      if (error || !data) {
        setError(
          apiErrorMessage(error) ||
            t("tenant.createFailed", "Could not create the tenant."),
        );
        return;
      }
      notifyTenantsChanged();
      void onCreated().catch(() => {});
      if (data.invite) setInviteUrl(data.invite.acceptUrl);
      else modal.close();
    } catch {
      setError(t("tenant.createFailed", "Could not create the tenant."));
    } finally {
      pending.current = false;
      setBusy(false);
    }
  }

  return (
    <>
      <Button onClick={() => modal.open()}>
        {t("admin.createTenant", "Create tenant")}
      </Button>
      <Modal
        modal={modal}
        title={t("admin.createTenant", "Create tenant")}
        busy={busy}
      >
        {inviteUrl ? (
          <div className="space-y-4">
            <FormField
              label={t(
                "tenant.firstAdminInvite",
                "First administrator invitation link",
              )}
            >
              <Input
                readOnly
                value={inviteUrl}
                onFocus={(event) => event.currentTarget.select()}
              />
            </FormField>
            <div className="flex justify-end">
              <Button onClick={modal.close}>
                {t("common.close", "Close")}
              </Button>
            </div>
          </div>
        ) : (
          <form ref={form} onSubmit={submit} className="space-y-4">
            <FormField label={t("tenant.name", "Name")}>
              <Input name="name" required maxLength={200} disabled={busy} />
            </FormField>
            <FormField label={t("tenant.slug", "Slug")}>
              <Input
                name="slug"
                required
                pattern="[a-z0-9](?:[a-z0-9\x2D]*[a-z0-9])?"
                maxLength={100}
                disabled={busy}
              />
            </FormField>
            <FormField
              label={t("tenant.firstAdminEmail", "First administrator email")}
            >
              <Input
                name="adminEmail"
                type="email"
                required
                maxLength={254}
                disabled={busy}
              />
            </FormField>
            {error && (
              <p role="alert" className="text-danger text-sm">
                {error}
              </p>
            )}
            <div className="flex justify-end gap-2">
              <Button variant="secondary" onClick={modal.close} disabled={busy}>
                {t("common.cancel", "Cancel")}
              </Button>
              <Button type="submit" loading={busy}>
                {t("common.create", "Create")}
              </Button>
            </div>
          </form>
        )}
      </Modal>
    </>
  );
}
