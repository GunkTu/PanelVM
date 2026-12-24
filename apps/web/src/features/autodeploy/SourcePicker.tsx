import { GitBranch, Upload } from 'lucide-react';
import { Input, ProgressBar } from '../../components';
import { formatBytes } from '../../lib/format';
import { gitProblem } from './autoDeployApi';

/** Pilihan sumber source code: arsip yang diunggah atau repositori Git. */
export interface SourceValue {
  mode: 'zip' | 'git';
  file: File | null;
  git: { url: string; branch: string };
}

export const initialSource = (git?: { url: string; branch: string } | null): SourceValue => ({
  mode: git ? 'git' : 'zip',
  file: null,
  git: git ?? { url: '', branch: 'main' },
});

const ARCHIVE_RE = /\.(zip|tar\.gz|tgz|tar)$/i;

/** Masalah pada pilihan saat ini; `ready` berarti bisa dikirim. Aturan sama dengan server (yang memeriksa ulang). */
export function sourceStatus(v: SourceValue): {
  zipBad: string | null;
  gitBad: string | null;
  ready: boolean;
} {
  const zipBad =
    v.mode === 'zip' && v.file && !ARCHIVE_RE.test(v.file.name)
      ? 'Format didukung: .zip, .tar.gz, .tgz, .tar.'
      : null;
  const gitBad = v.mode === 'git' ? gitProblem(v.git.url, v.git.branch) : null;
  return { zipBad, gitBad, ready: v.mode === 'zip' ? !!v.file && !zipBad : !gitBad };
}

/**
 * Pemilih sumber (Unggah arsip / Dari Git) yang dipakai formulir deploy baru dan pembaruan proyek. Murni
 * terkontrol: induk menyimpan nilainya dan memutuskan kapan kesalahan ditampilkan (`touched`).
 */
export function SourcePicker({
  value,
  onChange,
  touched,
  progress,
  idPrefix = 'autodeploy',
  zipHint = 'Folder vendor dan node_modules tidak perlu disertakan (dipasang ulang otomatis). Berkas .env di arsip tidak disalin.',
  gitHint = 'Hanya repositori publik tanpa kredensial. Repositori privat: unggah arsip.',
  className = '',
}: {
  value: SourceValue;
  onChange: (next: SourceValue) => void;
  touched: boolean;
  /** Persen kemajuan unggah, atau null bila tidak sedang mengunggah. */
  progress: number | null;
  /** Awalan id supaya dua pemilih di satu halaman tidak bentrok. */
  idPrefix?: string;
  zipHint?: string;
  gitHint?: string;
  className?: string;
}) {
  const { zipBad, gitBad } = sourceStatus(value);
  const { mode, file, git } = value;
  const fileId = `${idPrefix}-file`;
  return (
    <div className={className}>
      <p className="mb-1.5 text-sm font-medium text-slate-700">Sumber source code</p>
      <div className="inline-flex gap-1 rounded-xl bg-slate-200/60 p-1" role="group">
        {(
          [
            ['zip', 'Unggah arsip', <Upload key="u" className="h-4 w-4" />],
            ['git', 'Dari Git', <GitBranch key="g" className="h-4 w-4" />],
          ] as const
        ).map(([k, label, icon]) => (
          <button
            key={k}
            type="button"
            aria-pressed={mode === k}
            onClick={() => onChange({ ...value, mode: k })}
            className={`inline-flex items-center gap-2 rounded-lg px-3.5 py-1.5 text-sm font-medium transition-all ${mode === k ? 'bg-surface text-ink shadow-(--shadow-card)' : 'text-slate-600 hover:text-ink'}`}
          >
            {icon}
            {label}
          </button>
        ))}
      </div>

      <div className="mt-4">
        {mode === 'zip' ? (
          <div>
            <label className="text-sm font-medium text-slate-700" htmlFor={fileId}>
              Arsip source code
            </label>
            <input
              id={fileId}
              type="file"
              accept=".zip,.tar,.tgz,.gz"
              className="mt-1.5 block w-full text-sm"
              onChange={(e) => onChange({ ...value, file: e.target.files?.[0] ?? null })}
            />
            <p className="mt-1.5 text-sm text-slate-500">
              .zip, .tar.gz, .tgz, atau .tar. {zipHint}
              {file ? ` Terpilih: ${file.name} (${formatBytes(file.size)}).` : ''}
            </p>
            {(zipBad || (touched && !file)) && (
              <p role="alert" className="mt-1 text-sm text-error-fg">
                {zipBad ?? 'Pilih arsip source code terlebih dulu.'}
              </p>
            )}
            {progress !== null && (
              <div className="mt-2">
                <ProgressBar solid percent={progress} label="Kemajuan unggah" />
                <p className="mt-1 text-xs text-slate-500">Mengunggah {progress}%</p>
              </div>
            )}
          </div>
        ) : (
          <div className="grid gap-4 sm:grid-cols-[2fr_1fr]">
            <Input
              label="URL repositori (https)"
              value={git.url}
              onChange={(e) => onChange({ ...value, git: { ...git, url: e.target.value } })}
              placeholder="https://github.com/user/repo.git"
              error={touched && gitBad ? gitBad : undefined}
              hint={gitHint}
            />
            <Input
              label="Branch"
              value={git.branch}
              onChange={(e) => onChange({ ...value, git: { ...git, branch: e.target.value } })}
            />
          </div>
        )}
      </div>
    </div>
  );
}
