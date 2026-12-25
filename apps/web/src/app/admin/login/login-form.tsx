"use client";

import { useEffect, useState } from "react";
import { useRouter } from "next/navigation";

export function AdminLoginForm() {
  const router = useRouter();
  const [password, setPassword] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [retryAfterSec, setRetryAfterSec] = useState<number>(0);

  useEffect(() => {
    if (retryAfterSec <= 0) return;
    const timer = setInterval(() => {
      setRetryAfterSec((prev) => (prev > 1 ? prev - 1 : 0));
    }, 1000);
    return () => clearInterval(timer);
  }, [retryAfterSec]);

  async function handleSubmit(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (submitting || retryAfterSec > 0) return;
    if (!password.trim()) {
      setErrorMessage("Введите пароль владельца");
      return;
    }

    setSubmitting(true);
    setErrorMessage(null);

    try {
      const res = await fetch("/api/admin/auth/login", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ password })
      });

      const data = (await res.json().catch(() => ({}))) as {
        authenticated?: boolean;
        error?: string;
        code?: string;
        retry_after_sec?: number;
      };

      if (!res.ok) {
        if (res.status === 429) {
          const retryHeader = Number(res.headers.get("retry-after") ?? data.retry_after_sec ?? 60);
          const seconds = Number.isFinite(retryHeader) && retryHeader > 0 ? retryHeader : 60;
          setRetryAfterSec(seconds);
          setErrorMessage(
            data.error ?? "Превышен лимит попыток входа. Повторите после окончания таймера."
          );
        } else {
          setErrorMessage(data.error ?? "Не удалось войти");
        }
        return;
      }

      setPassword("");
      router.replace("/admin");
      router.refresh();
    } catch {
      setErrorMessage("Ошибка сети при обращении к серверу");
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <main className="mx-auto flex min-h-screen max-w-md flex-col justify-center px-4 py-16 sm:px-6">
      <div className="rounded-xl border border-[#E5E2DC] bg-[#FFFFFF] p-6 sm:p-8">
        <div className="flex items-center gap-2.5">
          <span className="inline-block h-2.5 w-2.5 rounded-full bg-[#1A1918]" />
          <span className="text-sm font-medium text-[#6B6862]">ShipQueue</span>
        </div>

        <h1 className="mt-4 text-2xl font-medium tracking-[-0.02em] text-[#1A1918]">
          Вход на доску владельца
        </h1>
        <p className="mt-2 text-sm text-[#6B6862]">
          Введите пароль для доступа к проектам, квотам провайдеров и подтверждению выкатов.
        </p>

        <form onSubmit={handleSubmit} className="mt-6 space-y-4">
          <div>
            <label
              htmlFor="admin-password"
              className="block text-sm font-medium text-[#1A1918]"
            >
              Пароль
            </label>
            <input
              id="admin-password"
              name="password"
              type="password"
              autoComplete="current-password"
              autoFocus
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              disabled={submitting || retryAfterSec > 0}
              placeholder="Введите пароль"
              className="mt-1.5 block w-full rounded-lg border border-[#E5E2DC] bg-[#FAF9F7] px-3.5 py-2.5 text-base text-[#1A1918] placeholder-[#8C8880] outline-none transition-colors focus:border-[#1A1918] focus:bg-[#FFFFFF] disabled:opacity-60 sm:text-sm"
            />
          </div>

          {errorMessage ? (
            <div
              role="alert"
              className="rounded-lg border border-[#F0C8CA] bg-[#FDEBEC] px-3.5 py-2.5 text-sm text-[#9F2F2D]"
            >
              <p>{errorMessage}</p>
              {retryAfterSec > 0 ? (
                <p className="mt-1 font-mono-tabular text-xs">
                  Повторная попытка через {retryAfterSec} с
                </p>
              ) : null}
            </div>
          ) : null}

          <button
            type="submit"
            disabled={submitting || retryAfterSec > 0}
            className="w-full rounded-lg bg-[#1A1918] px-4 py-2.5 text-sm font-medium text-[#FFFFFF] transition-colors hover:bg-[#33312E] active:scale-[0.99] disabled:cursor-not-allowed disabled:opacity-50"
          >
            {submitting ? "Проверка..." : "Войти"}
          </button>
        </form>
      </div>
    </main>
  );
}
