import { SquareTerminal } from 'lucide-react';
import type { ReactNode } from 'react';
import { ThemeToggle } from '../../components';

/**
 * Kerangka halaman masuk (login, 2FA, setup 2FA): latar navy gelap dengan cahaya lembut yang bergerak pelan dan
 * kisi halus, satu kartu putih berbingkai gradien di tengah. Tanpa teks promosi; fokus pada form.
 * Gerak hanya transform dan dimatikan otomatis oleh aturan prefers-reduced-motion global.
 */
export function AuthShell({
  title,
  subtitle,
  children,
}: {
  title: string;
  subtitle?: string;
  children: ReactNode;
}) {
  return (
    <div className="relative isolate flex min-h-[100dvh] items-center justify-center overflow-hidden bg-navy-dark px-4 py-10">
      <div aria-hidden="true" className="pointer-events-none absolute inset-0 -z-10">
        <div className="auth-blob-a absolute -top-[20%] -left-[15%] h-[70vmax] w-[70vmax] rounded-full bg-[radial-gradient(closest-side,rgb(22_51_118/0.95),transparent)]" />
        <div className="auth-blob-b absolute -right-[20%] -bottom-[30%] h-[60vmax] w-[60vmax] rounded-full bg-[radial-gradient(closest-side,rgb(245_183_0/0.16),transparent)]" />
        <div className="absolute inset-0 [background-image:linear-gradient(rgb(255_255_255/0.06)_1px,transparent_1px),linear-gradient(90deg,rgb(255_255_255/0.06)_1px,transparent_1px)] [background-size:56px_56px] [mask-image:radial-gradient(ellipse_at_center,black_25%,transparent_72%)]" />
      </div>

      <div className="palette-light absolute top-4 right-4">
        <ThemeToggle onDark />
      </div>

      <main className="w-full max-w-[25rem] animate-pop-in">
        <div className="rounded-3xl bg-gradient-to-b from-white/35 via-white/10 to-white/5 p-px shadow-[0_30px_80px_-20px_rgb(0_0_0/0.6)]">
          <div className="rounded-[calc(1.5rem-1px)] bg-surface p-7 sm:p-9">
            <div className="flex items-center gap-2.5">
              <span
                aria-hidden="true"
                className="flex h-9 w-9 items-center justify-center rounded-xl bg-navy text-yellow shadow-sm"
              >
                <SquareTerminal className="h-[1.15rem] w-[1.15rem]" />
              </span>
              <span className="text-[0.95rem] font-semibold tracking-tight text-ink">Panel VM</span>
            </div>

            <h1 className="mt-7 text-[1.75rem] leading-tight font-semibold tracking-tight text-ink">
              {title}
            </h1>
            {subtitle && (
              <p className="mt-1.5 text-sm leading-relaxed text-slate-600">{subtitle}</p>
            )}
            <div className="mt-7">{children}</div>
          </div>
        </div>
      </main>
    </div>
  );
}
