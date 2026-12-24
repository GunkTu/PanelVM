import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { AlertTriangle, Plus, ShieldCheck } from 'lucide-react';
import { useState } from 'react';
import {
  Badge,
  Button,
  ButtonAnchor,
  Card,
  JobLog,
  SectionTitle,
  Skeleton,
  useToast,
} from '../../components';
import { api } from '../../lib/api';
import {
  filesLink,
  keepProblem,
  KEEP_MAX,
  normalizeKeep,
  type SessionStarted,
  type SessionView,
  type UpdateChoices,
  type UpdatePlanResponse,
} from './autoDeployApi';
import { BlockersBox, DepsCard, WarningsBox } from './ReviewParts';

interface Flags {
  migrate?: boolean;
  optimize?: boolean;
  buildFrontend?: boolean;
}

const uniq = (xs: string[]): string[] => [...new Set(xs)];

/**
 * Tinjauan sebelum pembaruan: hasil analisis versi baru dibandingkan dengan proyek yang sudah ada, berkas yang tidak
 * akan ditimpa (otomatis, tersimpan, saran panel, dan pilihan Anda), variabel .env baru, serta dependensi. Rencana
 * dihitung server dari kondisi VM terkini setiap pilihan berubah, dan dihitung ulang sekali lagi saat Perbarui ditekan.
 */
export function UpdateReview({
  vmId,
  session,
  onDiscard,
  discarding,
}: {
  vmId: string;
  session: SessionView;
  onDiscard: () => void;
  discarding: boolean;
}) {
  const toast = useToast();
  const qc = useQueryClient();
  const analysis = session.analysis!;
  const target = session.target!;
  const base = `/api/vms/${vmId}/autodeploy/${session.id}`;

  const [flags, setFlags] = useState<Flags>({});
  // null = belum diubah pengguna: pakai daftar bawaan dari server (tersimpan + saran panel).
  const [keepDraft, setKeepDraft] = useState<string[] | null>(null);
  const [custom, setCustom] = useState('');
  const [customError, setCustomError] = useState<string | null>(null);
  const [showOld, setShowOld] = useState(false);

  const choices: UpdateChoices = { ...flags, ...(keepDraft !== null ? { keep: keepDraft } : {}) };
  const planQ = useQuery({
    queryKey: ['autodeploy-update-plan', vmId, session.id, choices],
    queryFn: () =>
      api<UpdatePlanResponse>(`${base}/update-plan`, { method: 'POST', body: choices }),
    placeholderData: (prev) => prev,
    retry: false,
    gcTime: 0,
  });
  const data = planQ.data;
  const plan = data?.plan;
  const chosen = plan?.chosen;
  const keepInfo = data?.keep;
  const chosenKeep = keepDraft ?? keepInfo?.chosen ?? [];
  const options = uniq([...(keepInfo?.saved ?? []), ...(keepInfo?.suggested ?? []), ...chosenKeep]);

  const start = useMutation({
    mutationFn: () =>
      api<SessionStarted>(`${base}/update-start`, {
        method: 'POST',
        // Kirim persis yang ditinjau (termasuk daftar berkas yang dilindungi), bukan hitungan ulang di server.
        body: {
          migrate: chosen?.migrate,
          optimize: chosen?.optimize,
          buildFrontend: chosen?.buildFrontend,
          keep: chosenKeep,
        },
      }),
    onSuccess: () => {
      toast.show('info', 'Pembaruan berjalan. Pantau lognya di bawah.');
      void qc.invalidateQueries({ queryKey: ['autodeploy', vmId, session.id] });
    },
    onError: (e: Error) => {
      toast.show('error', e.message);
      void qc.invalidateQueries({ queryKey: ['autodeploy', vmId, session.id] });
    },
  });

  const laravel = analysis.php?.siteKind === 'laravel';
  const frontend = analysis.php?.frontendBuild === true;
  const blockers = plan?.blockers ?? [];
  const pending = planQ.isFetching;
  const canStart = !!plan && blockers.length === 0 && !pending && !start.isPending;
  const envMissing = data?.envMissing ?? [];

  const toggleKeep = (path: string, on: boolean) =>
    setKeepDraft(on ? uniq([...chosenKeep, path]) : chosenKeep.filter((x) => x !== path));

  const addCustom = () => {
    const bad = keepProblem(custom);
    if (bad) return setCustomError(bad);
    const n = normalizeKeep(custom)!;
    if (!chosenKeep.includes(n)) {
      if (chosenKeep.length >= KEEP_MAX)
        return setCustomError(
          `Maksimal ${KEEP_MAX} berkas yang dilindungi. Hapus centang yang tidak perlu dulu.`,
        );
      setKeepDraft([...chosenKeep, n]);
    }
    setCustom('');
    setCustomError(null);
  };

  const tag = (path: string): string =>
    keepInfo?.saved.includes(path)
      ? 'tersimpan dari pembaruan sebelumnya'
      : keepInfo?.suggested.includes(path)
        ? 'disarankan: ada di proyek Anda dan di versi baru'
        : 'ditambahkan oleh Anda';

  return (
    <div className="space-y-4">
      {session.error && session.deployJobId && (
        <div
          role="alert"
          className="rounded-xl border border-red-200 bg-red-50 p-4 text-sm text-red-900"
        >
          <p className="flex items-center gap-2 font-semibold">
            <AlertTriangle aria-hidden="true" className="h-4 w-4" />
            Percobaan pembaruan sebelumnya gagal
          </p>
          <p className="mt-1">{session.error}</p>
          <p className="mt-1 text-red-800">
            Sebagian berkas mungkin sudah diganti dengan versi baru. Lihat lognya dan perbaiki
            penyebabnya, lalu tekan Perbarui sekarang lagi (aman diulang dengan source yang sama).
          </p>
          <Button size="sm" variant="ghost" className="mt-2" onClick={() => setShowOld((v) => !v)}>
            {showOld ? 'Sembunyikan log' : 'Lihat log percobaan tadi'}
          </Button>
          {showOld && (
            <div className="mt-3">
              <JobLog key={session.deployJobId} vmId={vmId} jobId={session.deployJobId} />
            </div>
          )}
        </div>
      )}

      <Card>
        <div className="flex flex-wrap items-center gap-2">
          <h2 className="text-lg font-semibold text-ink">{analysis.label}</h2>
          <Badge tone={analysis.family === 'unknown' ? 'error' : 'success'} dot>
            {analysis.family === 'unknown' ? 'Tidak dikenali' : 'Terdeteksi'}
          </Badge>
          <span className="text-sm text-slate-500">
            {session.source.kind === 'git'
              ? `Git: ${session.source.url} (${session.source.branch})`
              : `Arsip: ${session.source.filename}`}
          </span>
        </div>
        <p className="mt-2 text-sm text-slate-600">
          Versi baru ini akan menggantikan isi proyek <strong>{target.name}</strong> ({target.label}
          ) di VM. Periksa pengaturan di bawah, lalu tekan Perbarui sekarang.
        </p>
        {analysis.hints.length > 0 && (
          <ul className="mt-3 list-disc space-y-1 pl-5 text-sm text-slate-600">
            {analysis.hints.map((h) => (
              <li key={h}>{h}</li>
            ))}
          </ul>
        )}
      </Card>

      <Card>
        <SectionTitle>Pengaturan pembaruan</SectionTitle>
        {!plan && planQ.isLoading && (
          <div className="space-y-3" aria-busy="true">
            <Skeleton className="h-10" />
            <Skeleton className="h-10" />
          </div>
        )}
        {planQ.error && (
          <p role="alert" className="rounded-xl border border-red-200 bg-red-50 p-3 text-red-900">
            {planQ.error.message}
          </p>
        )}
        {plan && chosen && keepInfo && (
          <div className="space-y-5">
            {(laravel || frontend) && (
              <fieldset className="space-y-1.5 rounded-xl bg-slate-50 p-4">
                <legend className="px-1 text-xs font-medium text-slate-600">
                  Setelah kode diperbarui
                </legend>
                {laravel && (
                  <>
                    <label className="flex items-center gap-2 text-sm">
                      <input
                        type="checkbox"
                        checked={flags.migrate ?? chosen.migrate}
                        onChange={(e) => setFlags((f) => ({ ...f, migrate: e.target.checked }))}
                      />
                      Jalankan migrasi database
                    </label>
                    <p className="pl-6 text-xs text-slate-500">
                      Migrasi mengubah struktur database. Panel tidak membuat cadangan database;
                      ekspor dulu lewat Database Manager bila datanya penting.
                    </p>
                    <label className="flex items-center gap-2 text-sm">
                      <input
                        type="checkbox"
                        checked={flags.optimize ?? chosen.optimize}
                        onChange={(e) => setFlags((f) => ({ ...f, optimize: e.target.checked }))}
                      />
                      Cache ulang konfigurasi, route, dan view
                    </label>
                  </>
                )}
                {frontend && (
                  <label className="flex items-center gap-2 text-sm">
                    <input
                      type="checkbox"
                      checked={flags.buildFrontend ?? chosen.buildFrontend}
                      onChange={(e) => setFlags((f) => ({ ...f, buildFrontend: e.target.checked }))}
                    />
                    Build ulang aset frontend (npm run build)
                  </label>
                )}
              </fieldset>
            )}

            <div>
              <p className="flex items-center gap-1.5 text-sm font-medium text-slate-700">
                <ShieldCheck aria-hidden="true" className="h-4 w-4 text-success-fg" />
                Berkas dan folder yang tidak ditimpa
              </p>
              <p className="mt-1 text-sm text-slate-500">
                Selalu dilindungi panel (data dan konfigurasi aplikasi):
              </p>
              <ul className="mt-1.5 flex flex-wrap gap-1.5" aria-label="Dilindungi otomatis">
                {keepInfo.protected.map((p) => (
                  <li
                    key={p}
                    className="rounded-md bg-slate-100 px-2 py-0.5 font-mono text-xs text-slate-700"
                  >
                    {p}
                  </li>
                ))}
              </ul>

              {options.length > 0 && (
                <fieldset className="mt-3 space-y-1.5 rounded-xl bg-slate-50 p-4">
                  <legend className="px-1 text-xs font-medium text-slate-600">
                    Dilindungi atas pilihan (hilangkan centang bila ingin ditimpa)
                  </legend>
                  {options.map((p) => (
                    <label key={p} className="flex items-start gap-2 text-sm">
                      <input
                        type="checkbox"
                        className="mt-0.5"
                        checked={chosenKeep.includes(p)}
                        onChange={(e) => toggleKeep(p, e.target.checked)}
                      />
                      <span>
                        <span className="font-mono">{p}</span>
                        <span className="block text-xs text-slate-500">{tag(p)}</span>
                      </span>
                    </label>
                  ))}
                </fieldset>
              )}

              <div className="mt-3">
                <label htmlFor="update-keep-custom" className="text-sm font-medium text-slate-700">
                  Lindungi berkas atau folder lain
                </label>
                <div className="mt-1.5 flex items-center gap-2">
                  <input
                    id="update-keep-custom"
                    className="h-10 w-full px-3 font-mono text-sm"
                    value={custom}
                    onChange={(e) => {
                      setCustom(e.target.value);
                      setCustomError(null);
                    }}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter') {
                        e.preventDefault();
                        addCustom();
                      }
                    }}
                    placeholder="includes/koneksi.php"
                    autoComplete="off"
                    spellCheck={false}
                    aria-invalid={customError ? true : undefined}
                  />
                  <Button variant="ghost" icon={<Plus />} onClick={addCustom}>
                    Tambah
                  </Button>
                </div>
                {customError ? (
                  <p role="alert" className="mt-1 text-sm text-error-fg">
                    {customError}
                  </p>
                ) : (
                  <p className="mt-1 text-sm text-slate-500">
                    Jalur relatif terhadap folder proyek. Folder (mis. uploads) melindungi seluruh
                    isinya. Cocok untuk koneksi database yang ditulis langsung di kode atau data
                    yang disimpan di folder proyek.
                  </p>
                )}
              </div>
            </div>
          </div>
        )}
      </Card>

      {envMissing.length > 0 && (
        <div
          role="status"
          className="rounded-xl border border-amber-300 bg-amber-50 p-4 text-sm text-amber-950"
        >
          <p className="font-semibold">Versi baru memakai variabel .env yang belum ada</p>
          <p className="mt-1">
            Berkas .env Anda tidak diubah oleh pembaruan. Tambahkan variabel berikut agar aplikasi
            tidak error (nilainya isi sendiri):
          </p>
          <p className="mt-1 font-mono text-xs break-words">{envMissing.join(', ')}</p>
          {target.envPath && (
            <ButtonAnchor
              className="mt-2"
              size="sm"
              variant="ghost"
              href={filesLink(vmId, target.path, target.envPath)}
              target="_blank"
              rel="noreferrer"
            >
              Edit .env di tab baru
            </ButtonAnchor>
          )}
        </div>
      )}

      {plan && <DepsCard deps={plan.deps} steps={plan.steps} os={data?.os} />}

      <WarningsBox items={plan?.warnings ?? analysis.warnings} />
      <BlockersBox title="Belum bisa diperbarui" items={blockers} />

      <p className="text-sm text-slate-500">
        Berkas lama yang tidak ada di versi baru dibiarkan (tidak dihapus). Panel tidak menyimpan
        salinan versi lama; untuk kembali, jalankan Perbarui lagi dengan arsip atau branch/tag versi
        sebelumnya.
      </p>

      <div className="flex flex-wrap items-center gap-2">
        <Button loading={start.isPending} disabled={!canStart} onClick={() => start.mutate()}>
          Perbarui sekarang
        </Button>
        <Button variant="ghost" loading={discarding} onClick={onDiscard}>
          Batalkan pembaruan
        </Button>
        {pending && plan && <span className="text-sm text-slate-500">Memeriksa rencana...</span>}
      </div>
    </div>
  );
}
