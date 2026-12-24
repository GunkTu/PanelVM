import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { AlertTriangle, Download } from 'lucide-react';
import { useState } from 'react';
import { Link } from 'react-router-dom';
import { Badge, Button, Input, Modal, Skeleton, useToast } from '../../components';
import { buttonClasses } from '../../components/Button';
import { selectClass } from '../../components/Input';
import { api } from '../../lib/api';
import { formatBytes, formatTime } from '../../lib/format';
import type { Job } from '../../lib/types';
import type { CopyKind, CopyPlan } from './awsCopyApi';

type DbMode = 'auto' | 'name' | 'none' | 'manual';

const TYPE_LABEL = { laravel: 'Laravel', php: 'PHP', node: 'Node.js', static: 'Statis' } as const;
const STEP_LABEL: Record<string, string> = {
  periksa: 'pemeriksaan AWS',
  aktif: 'pemeriksaan situs aktif di AWS',
  baca: 'pembacaan situs',
  mulai: 'persiapan di AWS',
  berkas: 'pengiriman berkas',
  env: 'pengiriman .env',
  database: 'pengiriman database',
  terapkan: 'penerapan di AWS',
};
const DOMAIN_RE = /^(?=.{4,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;

/**
 * Dialog konfirmasi "Salin ke AWS" (khusus admin). Menampilkan hasil bacaan situs di CT (hanya baca), pilihan database,
 * dan peringatan. Salinan bukan pemindahan: situs di CT tetap berjalan dan tombol ini boleh ditekan berulang.
 */
export function AwsCopyDialog({
  open,
  vmId,
  kind,
  id,
  onClose,
  onStarted,
}: {
  open: boolean;
  vmId: string;
  kind: CopyKind;
  id: string;
  onClose: () => void;
  onStarted: (job: Job) => void;
}) {
  const toast = useToast();
  const qc = useQueryClient();
  const plan = useQuery({
    queryKey: ['aws-copy-plan', vmId, kind, id],
    enabled: open,
    gcTime: 0,
    retry: false,
    queryFn: () =>
      api<CopyPlan>(`/api/vms/${vmId}/aws-copy/plan?kind=${kind}&id=${encodeURIComponent(id)}`),
  });
  const p = plan.data;
  const aws = p?.aws;
  // Situs ini sedang melayani pengunjung di AWS (dibaca langsung dari AWS saat dialog dibuka). Penyalinan biasa
  // tidak ditawarkan di keadaan ini; admin harus memilih "Timpa data di AWS" secara sadar atau membatalkan.
  const needsOverwrite = aws?.siteActive === true;

  // Draft null = belum diubah pengguna; nilai awal diturunkan dari hasil bacaan (tanpa setState di effect).
  const [modeDraft, setModeDraft] = useState<DbMode | null>(null);
  const [nameDraft, setNameDraft] = useState<string | null>(null);
  const [extra, setExtra] = useState('');
  const [workersDraft, setWorkersDraft] = useState<boolean | null>(null);
  const [dbUser, setDbUser] = useState('');
  const [dbPassword, setDbPassword] = useState('');

  const envDbName = p?.envDb?.engine === 'mysql' ? p.envDb.database : null;
  const prevMode = p?.previous?.dbChoice?.mode as DbMode | undefined;
  const mode: DbMode = modeDraft ?? prevMode ?? (envDbName ? 'auto' : 'none');
  const dbName =
    nameDraft ?? p?.previous?.dbChoice?.name ?? envDbName ?? p?.databases[0]?.name ?? '';
  const workers = workersDraft ?? p?.suggestion.workers ?? false;
  const effectiveDb = mode === 'auto' ? envDbName : mode === 'none' ? null : dbName || envDbName;

  const extraDomains = extra
    .split(/[\s,]+/)
    .map((d) => d.trim().toLowerCase())
    .filter(Boolean);
  const badDomain = extraDomains.find((d) => !DOMAIN_RE.test(d));

  const close = () => {
    setModeDraft(null);
    setNameDraft(null);
    setExtra('');
    setWorkersDraft(null);
    setDbUser('');
    setDbPassword('');
    onClose();
  };

  const start = useMutation({
    mutationFn: (override?: { mode: DbMode; name?: string }) => {
      const m = override?.mode ?? mode;
      const n = override ? override.name : dbName || undefined;
      return api<Job>(`/api/vms/${vmId}/aws-copy`, {
        method: 'POST',
        body: {
          kind,
          id,
          database:
            m === 'name' || m === 'manual' ? { mode: m, ...(n ? { name: n } : {}) } : { mode: m },
          extraDomains,
          ...(p?.source.type === 'laravel' ? { workers } : {}),
          ...(dbUser ? { dbUser, dbPassword } : {}),
          // Hanya dikirim bila admin memilih "Timpa data di AWS" untuk situs yang sedang aktif di AWS.
          // Dalam keadaan lain field ini tidak ada sama sekali.
          ...(needsOverwrite ? { overwrite: true } : {}),
        },
      });
    },
    onSuccess: async (job) => {
      await qc.invalidateQueries({ queryKey: ['aws-copy', vmId] });
      toast.show('info', 'Penyalinan ke AWS berjalan. Pantau lognya di halaman ini.');
      close();
      onStarted(job);
    },
    onError: (e: Error) => toast.show('error', e.message),
  });

  const ready = !!p && !!aws?.configured && !!aws.approved;
  const prev = p?.previous;
  const dbFailed = !!prev && prev.lastOk === false && prev.failedStep === 'database';
  const hasDbChoices = p?.source.type !== 'static';
  const canSubmit =
    ready && !badDomain && (mode !== 'name' || !!dbName) && (!dbUser || !!dbPassword);

  return (
    <Modal
      open={open}
      wide
      title={`Salin ke AWS: ${p?.source.title ?? ''}`}
      onClose={close}
      footer={
        <>
          <Button variant="ghost" onClick={close}>
            Batal
          </Button>
          {ready && dbFailed && effectiveDb && (
            <>
              <a
                className={buttonClasses('secondary', 'md')}
                href={`/api/vms/${vmId}/aws-copy/dump?database=${encodeURIComponent(effectiveDb)}`}
                download
              >
                <Download aria-hidden="true" className="mr-1.5 h-4 w-4" />
                Unduh dump (.sql.gz)
              </a>
              <Button
                variant="secondary"
                loading={start.isPending}
                onClick={() => start.mutate({ mode: 'manual', name: effectiveDb })}
              >
                {needsOverwrite ? 'Timpa tanpa data database' : 'Salin tanpa data database'}
              </Button>
            </>
          )}
          {needsOverwrite ? (
            <Button
              variant="danger"
              loading={start.isPending}
              disabled={!canSubmit}
              onClick={() => start.mutate(undefined)}
            >
              Timpa data di AWS
            </Button>
          ) : (
            <Button
              loading={start.isPending}
              disabled={!canSubmit}
              onClick={() => start.mutate(undefined)}
            >
              Salin ke AWS
            </Button>
          )}
        </>
      }
    >
      {plan.isLoading && (
        <div className="space-y-3" aria-busy="true">
          <Skeleton className="h-5 w-2/3" />
          <Skeleton className="h-20" />
          <Skeleton className="h-10" />
        </div>
      )}
      {plan.error && (
        <p role="alert" className="rounded-xl border border-red-200 bg-red-50 p-4 text-red-900">
          {plan.error.message}
        </p>
      )}

      {p && (
        <div className="space-y-4">
          <p className="text-slate-600">
            Ini <strong>salinan</strong>, bukan pemindahan: situs di CT tetap berjalan dan panel
            hanya membaca dari CT. Beralih ke AWS (DNS) dilakukan dari panel AWS, bukan di sini.
          </p>

          {!ready && (
            <p
              role="alert"
              className="rounded-xl border border-amber-200 bg-amber-50 p-3 text-amber-900"
            >
              {aws?.configured
                ? 'Host key server AWS belum disetujui.'
                : 'Koneksi ke server AWS belum diatur.'}{' '}
              <Link className="font-medium underline" to="/admin/aws">
                Buka pengaturan Server AWS
              </Link>{' '}
              lalu kembali ke sini.
            </p>
          )}

          {ready && needsOverwrite && (
            <div
              role="alert"
              className="rounded-xl border border-red-200 bg-red-50 p-3 text-red-900"
            >
              <p className="flex items-center gap-1.5 font-medium">
                <AlertTriangle aria-hidden="true" className="h-4 w-4" />
                Situs ini sedang melayani pengunjung di AWS.
              </p>
              <p className="mt-1">
                Menyalin menimpa data terbaru di AWS (database dan berkas). Pilih Batal bila tidak
                yakin; pilih &quot;Timpa data di AWS&quot; hanya bila data di CT memang yang
                terbaru. Aksi ini dicatat di audit log.
              </p>
            </div>
          )}

          {ready && !aws?.reachable && aws?.error && (
            <p
              role="status"
              className="rounded-xl border border-amber-200 bg-amber-50 p-3 text-amber-900"
            >
              Status situs di AWS tidak bisa dibaca sekarang ({aws.error}). Penyalinan tetap
              memeriksanya lagi saat dimulai.
            </p>
          )}

          {prev && prev.lastAt !== null && (
            <p className="flex flex-wrap items-center gap-2 text-sm text-slate-600">
              Terakhir disalin: {formatTime(prev.lastAt)}
              <Badge
                tone={prev.lastOk ? (prev.summary?.appError ? 'warning' : 'success') : 'error'}
              >
                {prev.lastOk
                  ? prev.summary?.appError
                    ? 'Terpasang, aplikasi error'
                    : 'Sukses'
                  : 'Gagal'}
              </Badge>
              {!prev.lastOk && prev.failedStep && (
                <span>(gagal di langkah {STEP_LABEL[prev.failedStep] ?? prev.failedStep})</span>
              )}
            </p>
          )}

          <dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-1 rounded-xl bg-slate-50 p-3">
            <dt className="text-slate-500">Domain</dt>
            <dd className="font-medium break-all text-navy">{p.source.domain}</dd>
            <dt className="text-slate-500">Jenis</dt>
            <dd>
              {TYPE_LABEL[p.source.type]}
              {p.source.php ? ` · PHP ${p.source.php}` : ''}
              {p.source.type === 'node' && p.source.start ? ` · ${p.source.start}` : ''}
            </dd>
            <dt className="text-slate-500">Folder</dt>
            <dd className="font-mono text-xs break-all">
              {p.source.rootPath}
              {p.source.docroot ? ` (dokumen: ${p.source.docroot})` : ''}
            </dd>
            <dt className="text-slate-500">Ukuran berkas</dt>
            <dd>± {formatBytes(p.fileBytes)} (sebelum dikompres)</dd>
            <dt className="text-slate-500">Nama di AWS</dt>
            <dd className="font-mono text-xs">{p.awsName}</dd>
            <dt className="text-slate-500">.env</dt>
            <dd>{p.envPresent ? 'Ada, ikut dikirim' : 'Tidak ada'}</dd>
          </dl>

          {p.warnings.length > 0 && (
            <div
              role="status"
              className="rounded-xl border border-amber-200 bg-amber-50 p-3 text-amber-900"
            >
              <p className="flex items-center gap-1.5 font-medium">
                <AlertTriangle aria-hidden="true" className="h-4 w-4" />
                Perhatikan sebelum menyalin
              </p>
              <ul className="mt-1 ml-5 list-disc space-y-1">
                {p.warnings.map((w) => (
                  <li key={w}>{w}</li>
                ))}
              </ul>
            </div>
          )}

          {hasDbChoices && (
            <fieldset className="space-y-2">
              <legend className="text-sm font-medium text-slate-700">Database</legend>
              <select
                aria-label="Pilihan database"
                className={selectClass}
                value={mode}
                onChange={(e) => setModeDraft(e.target.value as DbMode)}
              >
                {envDbName && <option value="auto">Ikuti .env: {envDbName} (salin data)</option>}
                <option value="name">Pilih database dari CT (salin data)</option>
                <option value="manual">Siapkan database di AWS, isi data manual</option>
                <option value="none">Tanpa database</option>
              </select>
              {(mode === 'name' || mode === 'manual') && (
                <>
                  {p.databases.length > 0 && mode === 'name' ? (
                    <select
                      aria-label="Database di CT"
                      className={selectClass}
                      value={dbName}
                      onChange={(e) => setNameDraft(e.target.value)}
                    >
                      {p.databases.map((d) => (
                        <option key={d.name} value={d.name}>
                          {d.name} ({formatBytes(d.sizeBytes)})
                        </option>
                      ))}
                    </select>
                  ) : (
                    <Input
                      label="Nama database"
                      value={dbName}
                      onChange={(e) => setNameDraft(e.target.value)}
                      hint="Huruf, angka, garis bawah. Nama ini dipakai di AWS."
                    />
                  )}
                </>
              )}
              {p.envDb?.engine === 'pgsql' && (
                <p className="text-sm text-amber-800">
                  Situs ini memakai PostgreSQL; penerima di AWS baru mendukung MySQL/MariaDB.
                </p>
              )}
              {!p.dbEngine?.managed && mode !== 'none' && mode !== 'manual' && (
                <p className="text-sm text-amber-800">
                  Panel tidak bisa membaca database di CT
                  {p.dbEngine?.problem ? ` (${p.dbEngine.problem})` : ''}. Pilih &quot;isi data
                  manual&quot; atau &quot;Tanpa database&quot;.
                </p>
              )}
            </fieldset>
          )}

          {p.source.type === 'laravel' && (
            <label className="flex items-start gap-2">
              <input
                type="checkbox"
                className="mt-1"
                checked={workers}
                onChange={(e) => setWorkersDraft(e.target.checked)}
              />
              <span>
                Jalankan worker dan scheduler Laravel saat AWS melayani pengunjung
                <span className="block text-xs text-slate-500">
                  Saran otomatis:{' '}
                  {p.suggestion.workers ? 'ya (ada jadwal/worker di CT)' : 'tidak ada'}.
                </span>
              </span>
            </label>
          )}

          <Input
            label="Domain tambahan (opsional)"
            value={extra}
            onChange={(e) => setExtra(e.target.value)}
            placeholder="www.contoh.com"
            hint="Pisahkan dengan koma. Dipakai Nginx di AWS untuk memilih situs menurut domain."
            {...(badDomain ? { error: `Domain tidak valid: ${badDomain}` } : {})}
          />

          {hasDbChoices &&
            (mode === 'auto' || mode === 'name' || mode === 'manual') &&
            !p.envPresent && (
              <details className="rounded-xl border border-slate-200 p-3">
                <summary className="cursor-pointer text-sm font-medium text-slate-700">
                  Kredensial database (bila tidak ada di .env)
                </summary>
                <div className="mt-3 grid gap-3 sm:grid-cols-2">
                  <Input
                    label="User database"
                    value={dbUser}
                    onChange={(e) => setDbUser(e.target.value)}
                    autoComplete="off"
                  />
                  <Input
                    label="Password database"
                    type="password"
                    value={dbPassword}
                    onChange={(e) => setDbPassword(e.target.value)}
                    autoComplete="new-password"
                    hint="Hanya dikirim ke AWS, tidak disimpan di panel."
                  />
                </div>
              </details>
            )}
        </div>
      )}
    </Modal>
  );
}
