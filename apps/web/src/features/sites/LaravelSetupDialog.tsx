import { useMutation, useQuery } from '@tanstack/react-query';
import { useState } from 'react';
import { AlertTriangle, CheckCircle2, Circle, Database, Hand } from 'lucide-react';
import { Button, Modal, Skeleton, useToast } from '../../components';
import { api } from '../../lib/api';
import type { Job } from '../../lib/types';

interface Step {
  key: string;
  title: string;
  hint: string;
  state: 'done' | 'todo' | 'manual';
  runnable: boolean;
}
interface Status {
  domain: string;
  phpVersion: string;
  codeReady: boolean;
  steps: Step[];
  nextKey: string | null;
  pendingKeys: string[];
}

/**
 * "Siapkan Laravel": daftar langkah dalam urutan yang benar (env, composer, key, database, migrate, ...)
 * dengan status terdeteksi. Pengguna tinggal menekan satu tombol; urutan dijaga server.
 */
export function LaravelSetupDialog({
  open,
  vmId,
  site,
  onClose,
  onStarted,
  onOpenDatabase,
}: {
  open: boolean;
  vmId: string;
  site: { id: string; domain: string } | undefined;
  onClose: () => void;
  onStarted: (job: Job) => void;
  onOpenDatabase: () => void;
}) {
  const toast = useToast();
  const base = `/api/vms/${vmId}/sites/${site?.id}/laravel`;
  const [picked, setPicked] = useState<Set<string>>(new Set());

  const status = useQuery({
    queryKey: ['laravel-status', vmId, site?.id],
    enabled: open && !!site,
    retry: false,
    staleTime: 0,
    queryFn: () => api<Status>(`${base}/status`),
  });

  const run = useMutation({
    mutationFn: (keys: string[]) =>
      api<Job>(`${base}/setup`, { method: 'POST', body: { steps: keys } }),
    onSuccess: (job) => {
      setPicked(new Set());
      onStarted(job);
    },
    onError: (e: Error) => toast.show('error', e.message),
  });

  const data = status.data;
  const pending = data?.pendingKeys ?? [];
  const dbTodo = data?.steps.find((s) => s.key === 'database')?.state === 'todo';
  // Migrasi hanya aman bila .env database sudah terisi; sebelum itu jangan ditawarkan sebagai langkah "berikutnya".
  const toggle = (k: string) =>
    setPicked((p) => {
      const n = new Set(p);
      if (n.has(k)) n.delete(k);
      else n.add(k);
      return n;
    });

  const close = () => {
    setPicked(new Set());
    onClose();
  };

  return (
    <Modal
      open={open}
      wide
      title={`Siapkan Laravel: ${site?.domain ?? ''}`}
      onClose={close}
      footer={
        <>
          <Button variant="ghost" onClick={close}>
            Tutup
          </Button>
          {picked.size > 0 && (
            <Button
              variant="secondary"
              loading={run.isPending}
              onClick={() => run.mutate([...picked])}
            >
              Jalankan {picked.size} pilihan
            </Button>
          )}
          <Button
            loading={run.isPending}
            disabled={!data?.codeReady || pending.length === 0}
            onClick={() => run.mutate(pending)}
          >
            {pending.length === 0
              ? 'Semua langkah otomatis selesai'
              : `Jalankan ${pending.length} langkah yang belum`}
          </Button>
        </>
      }
    >
      {status.isLoading && (
        <div className="space-y-2">
          <Skeleton className="h-12" />
          <Skeleton className="h-12" />
          <Skeleton className="h-12" />
        </div>
      )}
      {status.isError && (
        <div
          role="alert"
          className="rounded-xl border border-red-200 bg-red-50 p-3 text-sm text-red-800"
        >
          {(status.error as Error).message}{' '}
          <button className="font-medium underline" onClick={() => status.refetch()}>
            Coba lagi
          </button>
        </div>
      )}
      {data && !data.codeReady && (
        <div className="mb-3 flex gap-2 rounded-xl border border-amber-200 bg-amber-50 p-3 text-sm text-amber-900">
          <AlertTriangle aria-hidden="true" className="mt-0.5 h-4 w-4 shrink-0" />
          <span>
            Kode Laravel belum ada di folder situs (file <code>artisan</code> dan{' '}
            <code>composer.json</code> tidak ditemukan). Lakukan <strong>Deploy kode</strong> dulu
            (unggah zip, URL, atau Git), lalu buka dialog ini lagi.
          </span>
        </div>
      )}
      {data && (
        <>
          <p className="mb-3 text-sm text-slate-600">
            Langkah di bawah sudah dalam <strong>urutan yang benar</strong>. Tekan tombol hijau di
            bawah dan panel menjalankannya berurutan; tidak perlu memikirkan artisan mana dulu.
          </p>
          <ol className="space-y-2">
            {data.steps.map((s, i) => {
              const isNext = s.key === data.nextKey;
              return (
                <li
                  key={s.key}
                  className={`flex items-start gap-3 rounded-xl border p-3 ${
                    isNext ? 'border-info/50 bg-info/5' : 'border-slate-200 bg-surface'
                  }`}
                >
                  <span className="mt-0.5 shrink-0">
                    {s.state === 'done' ? (
                      <CheckCircle2 aria-label="Selesai" className="h-5 w-5 text-success-fg" />
                    ) : s.state === 'manual' ? (
                      <Hand aria-label="Sesuai kebutuhan" className="h-5 w-5 text-slate-400" />
                    ) : (
                      <Circle aria-label="Belum" className="h-5 w-5 text-slate-300" />
                    )}
                  </span>
                  <div className="min-w-0 flex-1">
                    <div className="flex flex-wrap items-center gap-x-2 text-sm font-medium text-ink">
                      <span className="text-slate-400">{i + 1}.</span>
                      {s.title}
                      {isNext && (
                        <span className="rounded-full bg-info/10 px-2 py-0.5 text-xs text-info-fg">
                          berikutnya
                        </span>
                      )}
                    </div>
                    <p className="mt-0.5 text-xs text-slate-600">{s.hint}</p>
                    {s.key === 'database' && (
                      <Button
                        size="sm"
                        variant="secondary"
                        className="mt-2"
                        icon={<Database className="h-4 w-4" />}
                        onClick={onOpenDatabase}
                      >
                        {s.state === 'done' ? 'Ubah database' : 'Siapkan database'}
                      </Button>
                    )}
                  </div>
                  {s.runnable && data.codeReady && (
                    <label className="mt-1 flex items-center gap-1.5 text-xs text-slate-600">
                      <input
                        type="checkbox"
                        checked={picked.has(s.key)}
                        onChange={() => toggle(s.key)}
                        aria-label={`Pilih ${s.title}`}
                      />
                      pilih
                    </label>
                  )}
                </li>
              );
            })}
          </ol>
          {dbTodo && (
            <p className="mt-3 rounded-xl bg-slate-50 p-3 text-xs text-slate-600">
              Database belum terhubung di <code>.env</code>. Klik <strong>Siapkan database</strong>{' '}
              (membuat database + user dan mengisi <code>.env</code> otomatis) sebelum menjalankan{' '}
              <strong>migrasi</strong>. Bila migrasi dijalankan lebih awal, proses berhenti dan
              menunggu, tidak gagal.
            </p>
          )}
          <p className="mt-3 text-xs text-slate-500">
            Dibutuhkan versi PHP {data.phpVersion}. Setelah selesai, urutan tetap dijaga walau Anda
            memilih langkah secara acak.
          </p>
        </>
      )}
    </Modal>
  );
}
