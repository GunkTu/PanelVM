import { useMutation, useQuery } from '@tanstack/react-query';
import { AlertTriangle } from 'lucide-react';
import { useState } from 'react';
import { Link } from 'react-router-dom';
import { Badge, Button, Input, Modal, Skeleton, useToast } from '../../components';
import { selectClass } from '../../components/Input';
import { api } from '../../lib/api';
import { formatBytes, formatTime } from '../../lib/format';
import type { Job } from '../../lib/types';
import type { CopyKind } from './awsCopyApi';
import { parsePullPaths, pullPathProblem, type PullPlan } from './awsPullApi';

interface PlanParams {
  paths?: string;
  since?: number;
  database?: string;
}

const fmtRows = (n: number | null, exact: boolean): string =>
  n === null ? '-' : `${exact ? '' : '~'}${n.toLocaleString('id-ID')}`;

/**
 * Dialog "Tarik dari AWS" (khusus admin). Mengembalikan data terbaru dari AWS ke CT setelah perbaikan: database CT
 * DITIMPA (setelah dicadangkan otomatis) dan berkas yang dipilih menimpa berkas bernama sama. Pratinjau menunjukkan
 * selisih jumlah baris per tabel supaya admin tahu seberapa banyak data yang masuk selama situs dilayani AWS.
 */
export function AwsPullDialog({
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
  const [params, setParams] = useState<PlanParams>({});
  const plan = useQuery({
    queryKey: ['aws-pull-plan', vmId, kind, id, params],
    enabled: open,
    gcTime: 0,
    retry: false,
    placeholderData: (prev) => prev,
    queryFn: () => {
      const q = new URLSearchParams({ kind, id });
      if (params.paths !== undefined) q.set('paths', params.paths);
      if (params.since !== undefined) q.set('since', String(params.since));
      if (params.database) q.set('database', params.database);
      return api<PullPlan>(`/api/vms/${vmId}/aws-pull/plan?${q.toString()}`);
    },
  });
  const p = plan.data;

  // Draft null = belum diubah pengguna; nilai awal diturunkan dari pratinjau (tanpa setState di effect).
  const [pathsDraft, setPathsDraft] = useState<string | null>(null);
  const [onlyNewDraft, setOnlyNewDraft] = useState<boolean | null>(null);
  const [pullDbDraft, setPullDbDraft] = useState<boolean | null>(null);
  const [dbDraft, setDbDraft] = useState<string | null>(null);
  const [freeze, setFreeze] = useState(true);
  const [confirm, setConfirm] = useState('');

  const pathsText = pathsDraft ?? p?.applied.paths.join(', ') ?? '';
  const paths = parsePullPaths(pathsText);
  const badPath = paths.map((x) => ({ x, why: pullPathProblem(x) })).find((r) => r.why);
  const onlyNew = onlyNewDraft ?? (p ? p.applied.sinceMs !== null : false);
  const sinceMs = onlyNew ? (p?.suggestion.sinceMs ?? null) : null;
  const dbName = dbDraft ?? p?.home.database ?? '';
  const pullDb = pullDbDraft ?? (!!p?.awsDb && !!p.home.database);

  const appliedText = p?.applied.paths.join(', ') ?? '';
  const needsRefresh =
    !!p && (paths.join(', ') !== appliedText || sinceMs !== (p.applied.sinceMs ?? null));

  const close = () => {
    setParams({});
    setPathsDraft(null);
    setOnlyNewDraft(null);
    setPullDbDraft(null);
    setDbDraft(null);
    setFreeze(true);
    setConfirm('');
    onClose();
  };

  const refresh = () => {
    if (badPath) return;
    setParams({
      paths: paths.join(','),
      since: sinceMs ?? 0,
      ...(dbName ? { database: dbName } : {}),
    });
  };

  const start = useMutation({
    mutationFn: () =>
      api<Job>(`/api/vms/${vmId}/aws-pull`, {
        method: 'POST',
        body: {
          kind,
          id,
          database: pullDb && dbName ? dbName : null,
          paths,
          since: sinceMs,
          freeze,
          confirm: confirm.trim(),
        },
      }),
    onSuccess: (job) => {
      toast.show('info', 'Penarikan dari AWS berjalan. Pantau lognya di halaman ini.');
      close();
      onStarted(job);
    },
    onError: (e: Error) => toast.show('error', e.message),
  });

  const aws = p?.aws;
  const ready =
    !!p && !!aws?.configured && !!aws.approved && aws.reachable && aws.siteExists && aws.siteActive;
  const dbSelected = pullDb && !!dbName && !!p?.awsDb;
  const confirmOk = !!p && confirm.trim().toLowerCase() === p.source.domain.toLowerCase();
  const canSubmit = ready && (dbSelected || paths.length > 0) && !badPath && confirmOk;

  // Berkas di CT yang lebih baru daripada berkas terbaru di AWS: tanda ada perubahan di rumah yang akan tertimpa.
  const newerAtHome = (p?.awsPaths ?? []).flatMap((x) => {
    const h = p?.home.paths.find((y) => y.path === x.path);
    return h?.newestMs && x.newestMs && h.newestMs > x.newestMs + 1000 ? [{ aws: x, home: h }] : [];
  });
  const diffs = (p?.compare ?? []).filter((c) => (c.aws ?? 0) !== (c.home ?? 0));
  const lost = (p?.compare ?? []).filter((c) => (c.home ?? 0) > (c.aws ?? 0));

  return (
    <Modal
      open={open}
      wide
      title={`Tarik dari AWS: ${p?.source.title ?? ''}`}
      onClose={close}
      footer={
        <>
          <Button variant="ghost" onClick={close}>
            Batal
          </Button>
          <Button
            variant="danger"
            loading={start.isPending}
            disabled={!canSubmit}
            onClick={() => start.mutate()}
          >
            Tarik dan timpa data di CT
          </Button>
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
            Mengambil data terbaru dari AWS ke CT, dipakai setelah perbaikan rumah selesai. Ini{' '}
            <strong>menimpa</strong> database dan berkas yang dipilih di CT dengan isi dari AWS.
            Database CT dicadangkan otomatis lebih dulu. Mengalihkan DNS ke rumah dilakukan dari
            panel AWS, bukan di sini.
          </p>

          {!aws?.configured || !aws.approved ? (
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
          ) : !aws.reachable ? (
            <p role="alert" className="rounded-xl border border-red-200 bg-red-50 p-3 text-red-900">
              {aws.error ?? 'Server AWS tidak bisa dijangkau.'}
            </p>
          ) : !aws.siteExists ? (
            <p role="alert" className="rounded-xl border border-red-200 bg-red-50 p-3 text-red-900">
              Situs ini belum ada di AWS, jadi tidak ada yang bisa ditarik. Salin situsnya ke AWS
              lebih dulu.
            </p>
          ) : !aws.siteActive ? (
            <p role="alert" className="rounded-xl border border-red-200 bg-red-50 p-3 text-red-900">
              Situs ini tidak sedang melayani pengunjung di AWS (DNS masih ke rumah, atau sudah
              dikembalikan), jadi data di CT adalah yang terbaru dan tidak boleh ditimpa. Bila Anda
              tetap butuh data AWS, unduh dump dari panel AWS dan impor manual.
            </p>
          ) : (
            <p className="flex flex-wrap items-center gap-2 rounded-xl bg-slate-50 p-3 text-sm">
              <Badge tone="warning">Situs sedang aktif di AWS</Badge>
              {aws.frozen && <Badge tone="info">Sudah dibekukan</Badge>}
              <span className="text-slate-600">Nama di AWS: {p.awsName}</span>
            </p>
          )}

          {p.warnings.length > 0 && (
            <div
              role="status"
              className="rounded-xl border border-amber-200 bg-amber-50 p-3 text-amber-900"
            >
              <p className="flex items-center gap-1.5 font-medium">
                <AlertTriangle aria-hidden="true" className="h-4 w-4" />
                Perhatikan sebelum menarik
              </p>
              <ul className="mt-1 ml-5 list-disc space-y-1">
                {p.warnings.map((w) => (
                  <li key={w}>{w}</li>
                ))}
              </ul>
            </div>
          )}

          <fieldset className="space-y-2">
            <legend className="text-sm font-medium text-slate-700">Database</legend>
            {p.awsDb ? (
              <>
                <label className="flex items-start gap-2">
                  <input
                    type="checkbox"
                    className="mt-1"
                    checked={pullDb}
                    onChange={(e) => setPullDbDraft(e.target.checked)}
                  />
                  <span>
                    Tarik database <strong>{p.awsDb.name}</strong> dari AWS ({p.awsDb.engine}{' '}
                    {p.awsDb.version}, ± {formatBytes(p.awsDb.bytes)}) dan timpa database di CT
                  </span>
                </label>
                {pullDb && (
                  <select
                    aria-label="Database di CT yang ditimpa"
                    className={selectClass}
                    value={dbName}
                    onChange={(e) => {
                      setDbDraft(e.target.value);
                      setParams({ ...params, database: e.target.value });
                    }}
                  >
                    {!dbName && <option value="">Pilih database di CT...</option>}
                    {p.home.databases.map((d) => (
                      <option key={d} value={d}>
                        {d}
                      </option>
                    ))}
                  </select>
                )}
              </>
            ) : (
              <p className="text-sm text-slate-500">
                Situs ini tidak punya database di AWS. Bila datanya disimpan di berkas (mis.
                store.php), isi berkas itu di bawah.
              </p>
            )}

            {pullDb && p.awsDb && dbName && (
              <div className="rounded-xl border border-slate-200 p-3 text-sm">
                {diffs.length === 0 ? (
                  <p className="text-slate-600">
                    Jumlah baris di semua tabel sama antara AWS dan CT.
                  </p>
                ) : (
                  <>
                    <p className="mb-2 text-slate-700">
                      <strong>{diffs.length}</strong> dari {p.compare.length} tabel berbeda jumlah
                      barisnya (tanda ~ = perkiraan).
                    </p>
                    <table className="w-full text-left">
                      <thead className="text-xs text-slate-500">
                        <tr>
                          <th className="py-1 pr-2 font-medium">Tabel</th>
                          <th className="py-1 pr-2 text-right font-medium">AWS</th>
                          <th className="py-1 pr-2 text-right font-medium">CT</th>
                          <th className="py-1 text-right font-medium">Selisih</th>
                        </tr>
                      </thead>
                      <tbody>
                        {diffs.slice(0, 8).map((c) => {
                          const d = (c.aws ?? 0) - (c.home ?? 0);
                          return (
                            <tr key={c.table} className="border-t border-slate-100">
                              <td className="py-1 pr-2 font-mono text-xs">{c.table}</td>
                              <td className="py-1 pr-2 text-right">{fmtRows(c.aws, c.awsExact)}</td>
                              <td className="py-1 pr-2 text-right">
                                {fmtRows(c.home, c.homeExact)}
                              </td>
                              <td
                                className={`py-1 text-right font-medium ${d < 0 ? 'text-red-700' : 'text-slate-700'}`}
                              >
                                {d > 0 ? '+' : ''}
                                {d.toLocaleString('id-ID')}
                              </td>
                            </tr>
                          );
                        })}
                      </tbody>
                    </table>
                    {diffs.length > 8 && (
                      <p className="mt-1 text-xs text-slate-500">
                        dan {diffs.length - 8} tabel lain.
                      </p>
                    )}
                  </>
                )}
                {lost.length > 0 && (
                  <p
                    role="alert"
                    className="mt-2 rounded-lg border border-red-200 bg-red-50 p-2 text-red-900"
                  >
                    Di {lost.length} tabel (mis. {lost[0]!.table}) CT punya baris{' '}
                    <strong>lebih banyak</strong> daripada AWS. Baris itu akan hilang bila ditimpa.
                    Pastikan tidak ada data yang masuk ke rumah selama situs dilayani AWS.
                  </p>
                )}
              </div>
            )}
          </fieldset>

          <fieldset className="space-y-2">
            <legend className="text-sm font-medium text-slate-700">Berkas dan folder data</legend>
            <Input
              label="Folder atau berkas yang ditarik (relatif ke folder situs)"
              value={pathsText}
              onChange={(e) => setPathsDraft(e.target.value)}
              placeholder="storage/app, data/store.php"
              hint="Boleh folder atau satu berkas (mis. data/store.php). Relatif ke folder situs, bukan ke docroot (mis. public/data.php). Pisahkan dengan koma; kosongkan bila hanya database. Folder cache, sesi, log, vendor, dan .env tidak bisa ditarik."
              {...(badPath ? { error: `"${badPath.x}" ditolak: ${badPath.why}.` } : {})}
            />
            {p.suggestion.sinceAt !== null && (
              <label className="flex items-start gap-2">
                <input
                  type="checkbox"
                  className="mt-1"
                  checked={onlyNew}
                  onChange={(e) => setOnlyNewDraft(e.target.checked)}
                />
                <span>
                  Hanya berkas yang berubah sejak salinan terakhir ke AWS (
                  {formatTime(p.suggestion.sinceAt)})
                </span>
              </label>
            )}
            {needsRefresh && !badPath && (
              <Button variant="ghost" size="sm" loading={plan.isFetching} onClick={refresh}>
                Perbarui pratinjau folder
              </Button>
            )}
            {p.awsPaths.length > 0 && (
              <ul className="space-y-1 text-sm text-slate-600">
                {p.awsPaths.map((x) => {
                  const h = p.home.paths.find((y) => y.path === x.path);
                  return (
                    <li key={x.path}>
                      <span className="font-mono text-xs">{x.path}</span>
                      <br />
                      <span className="text-xs">
                        AWS:{' '}
                        {x.exists
                          ? `${x.files.toLocaleString('id-ID')} berkas, ${formatBytes(x.bytes)}${x.newestMs ? `, diubah ${formatTime(x.newestMs)}` : ''}`
                          : 'tidak ada'}
                        {' · '}CT:{' '}
                        {h?.exists
                          ? `${h.files.toLocaleString('id-ID')} berkas, ${formatBytes(h.bytes)}${h.newestMs ? `, diubah ${formatTime(h.newestMs)}` : ''}`
                          : 'tidak ada'}
                      </span>
                    </li>
                  );
                })}
              </ul>
            )}
            {newerAtHome.map(({ aws: x, home: h }) => (
              <p
                key={x.path}
                role="alert"
                className="rounded-lg border border-red-200 bg-red-50 p-2 text-sm text-red-900"
              >
                Di CT, <span className="font-mono text-xs">{x.path}</span> lebih baru (
                {formatTime(h.newestMs!)}) daripada di AWS ({formatTime(x.newestMs!)}). Bila
                berkasnya bernama sama, versi CT akan tertimpa dan perubahan itu hilang. Pastikan
                tidak ada data yang masuk ke rumah selama situs dilayani AWS.
              </p>
            ))}
          </fieldset>

          <label className="flex items-start gap-2">
            <input
              type="checkbox"
              className="mt-1"
              checked={freeze}
              onChange={(e) => setFreeze(e.target.checked)}
            />
            <span>
              Bekukan situs di AWS selama penarikan (disarankan)
              <span className="block text-xs text-slate-500">
                Pengunjung melihat halaman pemeliharaan sampai Anda mengalihkan DNS ke rumah lewat
                panel AWS, supaya tidak ada data baru yang tertinggal di AWS. Bila penarikan gagal,
                situs di AWS dibuka lagi otomatis.
              </span>
            </span>
          </label>

          <Input
            label={`Ketik ${p.source.domain} untuk menyetujui penimpaan data di CT`}
            value={confirm}
            onChange={(e) => setConfirm(e.target.value)}
            autoComplete="off"
          />
        </div>
      )}
    </Modal>
  );
}
