"use client";

import { useState, type FormEvent } from "react";
import { useRouter } from "next/navigation";
import { ThemeToggle } from "../../../components/theme-toggle";

interface PortalTeamGateProps {
  slug: string;
  projectName: string;
  tagline: string | null;
  hasTeamCode: boolean;
}

export function PortalTeamGate({
  slug,
  projectName,
  tagline,
  hasTeamCode
}: PortalTeamGateProps) {
  const router = useRouter();
  const [teamCode, setTeamCode] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const trimmed = teamCode.trim();
    if (!trimmed || busy) return;

    setBusy(true);
    setError(null);
    try {
      const res = await fetch(`/api/portal/${encodeURIComponent(slug)}/team-login`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-requested-with": "ShipQueuePortal"
        },
        body: JSON.stringify({ team_code: trimmed })
      });

      if (res.ok) {
        setTeamCode("");
        router.refresh();
        if (typeof window !== "undefined") {
          window.location.reload();
        }
        return;
      }

      const data = (await res.json().catch(() => ({}))) as { code?: string; error?: string };
      if (res.status === 429) {
        setError("Слишком много попыток входа. Пожалуйста, повторите чуть позже.");
      } else if (res.status === 401 || data.code === "INVALID_TEAM_CODE") {
        setError("Неверный командный код. Проверьте код или откройте портал из меню приложения.");
      } else {
        setError(data.error ?? "Не удалось войти на портал.");
      }
    } catch {
      setError("Ошибка сети при входе. Попробуйте ещё раз.");
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="min-h-screen bg-[#F8F7FC] px-4 py-12 text-[#171522] sm:px-6">
      <main className="mx-auto max-w-md">
        <div className="mb-4 flex justify-end">
          <ThemeToggle compact />
        </div>
        <section
          aria-label="Доступ к командному порталу"
          className="rounded-2xl border border-[#E5E1F0] bg-[#FFFFFF] p-6 shadow-xs sm:p-8"
        >
          <div className="flex items-center gap-3">
            <span className="grid h-10 w-10 shrink-0 place-items-center rounded-xl bg-[#F5F0FF] text-sm font-semibold text-[#5B1BC4]">
              {projectName.slice(0, 2).toUpperCase()}
            </span>
            <div className="min-w-0">
              <h1 className="truncate text-lg font-semibold tracking-[-0.015em] text-[#171522]">
                {projectName}
              </h1>
              {tagline ? (
                <p className="mt-0.5 text-xs text-[#5C5773]">{tagline}</p>
              ) : (
                <p className="mt-0.5 text-xs text-[#5C5773]">Закрытый портал команды</p>
              )}
            </div>
          </div>

          <div className="mt-6 rounded-xl border border-[#E5E1F0] bg-[#F8F7FC] p-4 text-sm leading-relaxed text-[#5C5773]">
            Доступ к очереди, идеям и отправке багов открыт только участникам команды. Откройте
            портал через пункт меню «Идеи и баги» внутри вашего приложения
            {hasTeamCode ? " или введите командный код ниже." : "."}
          </div>

          {error ? (
            <div
              role="alert"
              className="mt-4 rounded-xl border border-[#F0C8CA] bg-[#FDEBEC] px-4 py-3 text-xs text-[#9F2F2D]"
            >
              {error}
            </div>
          ) : null}

          {hasTeamCode ? (
            <form onSubmit={(e) => void handleSubmit(e)} className="mt-5 space-y-4">
              <div>
                <label
                  htmlFor="portal-team-code-input"
                  className="block text-xs font-medium text-[#171522]"
                >
                  Командный код
                </label>
                <input
                  id="portal-team-code-input"
                  name="team_code"
                  type="password"
                  autoComplete="current-password"
                  value={teamCode}
                  onChange={(e) => setTeamCode(e.target.value)}
                  placeholder="Введите командный код"
                  className="mt-1.5 min-h-[44px] w-full rounded-xl border border-[#E5E1F0] bg-[#FFFFFF] px-3.5 py-2.5 text-base text-[#171522] outline-none transition-colors focus:border-[#7D30EF] sm:text-sm"
                />
              </div>

              <button
                type="submit"
                disabled={busy || teamCode.trim().length === 0}
                className="min-h-[44px] w-full rounded-xl bg-[#7D30EF] px-4 py-2.5 text-sm font-medium text-[#FFFFFF] transition-colors hover:bg-[#5B1BC4] disabled:opacity-50"
              >
                {busy ? "Проверка..." : "Войти на портал"}
              </button>
            </form>
          ) : null}
        </section>
      </main>
    </div>
  );
}
