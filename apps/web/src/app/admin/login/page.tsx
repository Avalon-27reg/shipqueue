import { cookies } from "next/headers";
import { redirect } from "next/navigation";
import { getWebDbClient } from "../../../lib/db";
import { ADMIN_SESSION_COOKIE, authenticateAdminSessionToken } from "../../../lib/admin-auth";
import { AdminLoginForm } from "./login-form";

export const dynamic = "force-dynamic";

export default async function AdminLoginPage() {
  const cookieStore = await cookies();
  const token = cookieStore.get(ADMIN_SESSION_COOKIE)?.value;
  if (token) {
    const { db } = getWebDbClient();
    const session = await authenticateAdminSessionToken(db, token);
    if (session) {
      redirect("/admin");
    }
  }

  return <AdminLoginForm />;
}
