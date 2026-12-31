import type { Metadata } from "next";
import { cookies, headers } from "next/headers";
import { notFound, redirect } from "next/navigation";
import { sanitizeSourceScreen, sanitizeSourceVersion } from "@shipqueue/contracts";
import { getWebDbClient } from "../../../lib/db";
import { resolvePortalViewer } from "../../../lib/portal-auth";
import {
  getPortalRoadmap,
  getProjectBySlug,
  listPortalItems
} from "../../../lib/portal-service";
import { buildPortalBridgeRedirectUrl, PortalClient } from "./portal-client";
import { PortalTeamGate } from "./portal-team-gate";

export const dynamic = "force-dynamic";

export const metadata: Metadata = {
  title: "Портал идей и багов — ShipQueue",
  robots: {
    index: false,
    follow: false
  }
};

interface PortalPageProps {
  params: Promise<{ slug: string }>;
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}

function readSingleParam(value: string | string[] | undefined): string | null {
  if (typeof value === "string") return value;
  if (Array.isArray(value) && typeof value[0] === "string") return value[0];
  return null;
}

export default async function PortalPage({ params, searchParams }: PortalPageProps) {
  const [{ slug }, resolvedSearch] = await Promise.all([params, searchParams]);

  const rawTicket = readSingleParam(resolvedSearch.sq_ticket)?.trim();
  if (rawTicket) {
    redirect(buildPortalBridgeRedirectUrl(slug, resolvedSearch));
  }

  const { db } = getWebDbClient();
  const project = await getProjectBySlug(db, slug);
  if (!project || project.portalAccessMode === "disabled") {
    notFound();
  }

  const [cookieStore, reqHeaders] = await Promise.all([cookies(), headers()]);
  const cookieHeader = cookieStore
    .getAll()
    .map((c) => `${c.name}=${c.value}`)
    .join("; ");

  const syntheticHeaders = new Headers();
  if (cookieHeader) {
    syntheticHeaders.set("cookie", cookieHeader);
  }
  const forwardedFor = reqHeaders.get("x-forwarded-for");
  if (forwardedFor) {
    syntheticHeaders.set("x-forwarded-for", forwardedFor);
  }
  const host = reqHeaders.get("host") || "localhost";
  const syntheticRequest = new Request(`https://${host}/p/${encodeURIComponent(slug)}`, {
    headers: syntheticHeaders
  });

  const auth = await resolvePortalViewer(db, syntheticRequest, project, {
    allowAdminBypassTeamGate: true
  });
  if (!auth.ok) {
    if (project.portalAccessMode === "team_bridge") {
      return (
        <PortalTeamGate
          slug={project.slug}
          projectName={project.name}
          tagline={project.portalTagline ?? null}
          hasTeamCode={Boolean(project.portalTeamCodeHash)}
        />
      );
    }
    notFound();
  }

  const [roadmap, ideasRes, myItemsRes] = await Promise.all([
    getPortalRoadmap(db, project),
    listPortalItems(db, project, auth.viewer, { tab: "ideas", sort: "votes", limit: 50 }),
    auth.viewer
      ? listPortalItems(db, project, auth.viewer, { tab: "mine", sort: "newest", limit: 50 })
      : Promise.resolve({ items: [] })
  ]);

  const rawType = readSingleParam(resolvedSearch.type);
  const initialType = rawType === "bug" || rawType === "idea" ? rawType : null;
  const rawTab = readSingleParam(resolvedSearch.tab);
  const initialTab =
    rawTab === "roadmap" || rawTab === "ideas" || rawTab === "mine" ? rawTab : undefined;
  const initialFrom = sanitizeSourceScreen(readSingleParam(resolvedSearch.from));
  const initialVersion = sanitizeSourceVersion(readSingleParam(resolvedSearch.v));

  return (
    <PortalClient
      initialRoadmap={roadmap}
      initialIdeas={ideasRes.items}
      initialMyItems={myItemsRes.items}
      initialTab={initialTab}
      initialQuery={{
        type: initialType,
        from: initialFrom,
        v: initialVersion
      }}
      viewerRoleLabel={auth.viewer?.roleLabel ?? null}
    />
  );
}
