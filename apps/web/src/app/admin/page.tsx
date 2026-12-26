import { cookies } from "next/headers";
import { redirect } from "next/navigation";
import { getWebDbClient } from "../../lib/db";
import { ADMIN_SESSION_COOKIE, authenticateAdminSessionToken } from "../../lib/admin-auth";
import { getAdminOverview } from "../../lib/admin-service";
import { AdminDashboardClient } from "./admin-dashboard-client";

export const dynamic = "force-dynamic";

export default async function AdminPage() {
  const cookieStore = await cookies();
  const token = cookieStore.get(ADMIN_SESSION_COOKIE)?.value;
  const { db } = getWebDbClient();
  const session = await authenticateAdminSessionToken(db, token);

  if (!session) {
    redirect("/admin/login");
  }

  const initialOverview = await getAdminOverview(db);
  const brandLabel = process.env.SHIPQUEUE_BRAND_LABEL?.trim() || "Доска владельца";

  return (
    <AdminDashboardClient
      initialOverview={initialOverview}
      initialCsrfToken={session.csrfToken}
      brandLabel={brandLabel}
    />
  );
}
