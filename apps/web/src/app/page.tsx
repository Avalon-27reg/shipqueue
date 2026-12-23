import { PACKAGE_RUN_STATUSES } from "@shipqueue/contracts";

export default function HomePage() {
  return (
    <main className="mx-auto flex min-h-screen max-w-3xl flex-col justify-center px-6 py-16">
      <p className="text-xs font-medium tracking-widest text-zinc-500 uppercase">
        ShipQueue Control Plane
      </p>
      <h1 className="mt-3 text-3xl font-semibold tracking-tight text-zinc-900">
        Autonomous delivery queue, zero manual proxy loops.
      </h1>
      <p className="mt-4 text-base leading-relaxed text-zinc-600">
        Wave 1 foundation is online. Health checks are exposed at{" "}
        <code className="rounded bg-zinc-200/70 px-1.5 py-0.5 text-sm text-zinc-900">
          /api/health
        </code>{" "}
        with {PACKAGE_RUN_STATUSES.length} state-machine statuses configured.
      </p>
    </main>
  );
}
