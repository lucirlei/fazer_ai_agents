import { expect, test } from "bun:test";
import { PrismaPg } from "@prisma/adapter-pg";
import { PrismaClient } from "@/../generated/prisma/client";
import { provisionTenant, updateTenant } from "@/api/v1/tenants.admin.service";
import config from "@/config";
import { ConflictError, ForbiddenError } from "@/lib/errors";
import { runScopedOn, type TenantContext } from "@/lib/tenancy";

const appUrl = process.env.TEST_APP_DATABASE_URL;
const migrationUrl = process.env.MIGRATION_DATABASE_URL;

test.skipIf(!appUrl || !migrationUrl)(
  "provisions tenants with atomic first-admin invitations and isolates tenant administration",
  async () => {
    const app = new PrismaClient({
      adapter: new PrismaPg({ connectionString: appUrl }),
    });
    const owner = new PrismaClient({
      adapter: new PrismaPg({ connectionString: migrationUrl }),
    });
    const slug = `provision-${crypto.randomUUID()}`;
    const admin: TenantContext = {
      role: "SUPER_ADMIN",
      tenantId: null,
      userId: null,
    };
    const flag = config.multiTenantEnabled;
    config.multiTenantEnabled = true;
    try {
      const first = await provisionTenant(
        admin,
        { name: "Client A", slug },
        "a@example.test",
        app,
      );
      const second = await provisionTenant(
        admin,
        { name: "Client B", slug: `${slug}-b` },
        undefined,
        app,
      );
      const a = await owner.tenant.findUniqueOrThrow({ where: { slug } });
      const b = await owner.tenant.findUniqueOrThrow({
        where: { slug: second.tenant.slug },
      });
      const invitation = await owner.invitation.findFirstOrThrow({
        where: { tenantId: a.id },
      });
      expect(invitation.role).toBe("TENANT_ADMIN");
      expect(invitation.tokenHash).not.toBe(first.invite?.token);
      const tenantAdmin: TenantContext = {
        role: "TENANT_ADMIN",
        tenantId: a.id,
        userId: null,
      };
      await expect(
        provisionTenant(
          tenantAdmin,
          { name: "Refused", slug: `${slug}-refused` },
          undefined,
          app,
        ),
      ).rejects.toBeInstanceOf(ForbiddenError);
      await expect(
        updateTenant(tenantAdmin, b.id, { name: "Refused" }, app),
      ).rejects.toBeInstanceOf(ForbiddenError);
      expect(
        (await updateTenant(tenantAdmin, a.id, { name: "Renamed" }, app)).name,
      ).toBe("Renamed");
      expect(
        await runScopedOn(app, tenantAdmin, (db) =>
          db.tenant.findUnique({ where: { id: b.id } }),
        ),
      ).toBeNull();
      await expect(
        provisionTenant(admin, { name: "Duplicate", slug }, undefined, app),
      ).rejects.toBeInstanceOf(ConflictError);
      const failedSlug = `${slug}-failed`;
      await expect(
        provisionTenant(
          admin,
          { name: "Rollback", slug: failedSlug },
          "\u0000@example.test",
          app,
        ),
      ).rejects.toThrow();
      expect(
        await owner.tenant.findUnique({ where: { slug: failedSlug } }),
      ).toBeNull();
    } finally {
      config.multiTenantEnabled = flag;
      await owner.tenant.deleteMany({ where: { slug: { startsWith: slug } } });
      await Promise.all([app.$disconnect(), owner.$disconnect()]);
    }
  },
);
