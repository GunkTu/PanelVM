import { Badge } from '../../components';
import { formatTime } from '../../lib/format';
import type { CopyState } from './awsCopyApi';

/** Baris kecil "Terakhir disalin ke AWS: <waktu>, sukses/gagal" di daftar Website. */
export function AwsCopyStatus({ state }: { state: CopyState | undefined }) {
  if (!state || state.lastAt === null) return null;
  // Ditolak karena situs ini sedang melayani pengunjung di AWS dan penimpaan belum disetujui: bukan kegagalan.
  if (!state.lastOk && state.failedStep === 'aktif')
    return (
      <p className="mt-0.5 flex flex-wrap items-center gap-x-2 text-xs text-slate-500">
        <span>Terakhir dicoba disalin ke AWS: {formatTime(state.lastAt)}</span>
        <Badge tone="warning">Ditunda: situs sedang aktif di AWS</Badge>
      </p>
    );
  return (
    <p className="mt-0.5 flex flex-wrap items-center gap-x-2 text-xs text-slate-500">
      <span>Terakhir disalin ke AWS: {formatTime(state.lastAt)}</span>
      <Badge tone={state.lastOk ? (state.summary?.appError ? 'warning' : 'success') : 'error'}>
        {state.lastOk
          ? state.summary?.appError
            ? 'Terpasang, aplikasi error'
            : 'Sukses'
          : 'Gagal'}
      </Badge>
      {state.lastOk && state.summary?.ssl === false && (
        <Badge tone="warning">SSL belum terpasang di AWS</Badge>
      )}
    </p>
  );
}
