import { RotateCcw, TriangleAlert } from 'lucide-react';
import { useState } from 'react';
import { Button, Input, Modal } from '../../components';

export interface DeleteDialogProps {
  /** Nama item yang akan dihapus; `null` = dialog tertutup. */
  names: string[] | null;
  /** Item pertama adalah folder (menentukan teks dan konfirmasi hapus permanen untuk satu item). */
  firstIsDir: boolean;
  /** Lama item disimpan di Tempat Sampah (hari), dari server. */
  retentionDays: number;
  loading?: boolean;
  onConfirm: (permanent: boolean) => void;
  onCancel: () => void;
}

function Body({
  names,
  firstIsDir,
  retentionDays,
  loading,
  onConfirm,
  onCancel,
}: Omit<DeleteDialogProps, 'names'> & { names: string[] }) {
  const [permanent, setPermanent] = useState(false);
  const [typed, setTyped] = useState('');
  const many = names.length > 1;
  const requireText = many ? 'hapus' : firstIsDir ? names[0] : undefined;
  const allowed = !permanent || !requireText || typed === requireText;
  const what = many
    ? `${names.length} item yang dipilih (termasuk isi folder)`
    : firstIsDir
      ? `Folder "${names[0]}" beserta seluruh isinya`
      : `File "${names[0]}"`;

  return (
    <Modal
      open
      title={many ? `Hapus ${names.length} item` : `Hapus ${names[0]}`}
      onClose={onCancel}
      footer={
        <>
          <Button variant="ghost" onClick={onCancel}>
            Batal
          </Button>
          {permanent ? (
            <Button
              variant="danger"
              disabled={!allowed}
              loading={loading}
              onClick={() => onConfirm(true)}
            >
              Hapus permanen
            </Button>
          ) : (
            <Button variant="primary" loading={loading} onClick={() => onConfirm(false)}>
              Pindahkan ke Sampah
            </Button>
          )}
        </>
      }
    >
      {permanent ? (
        <div className="flex gap-3">
          <span
            aria-hidden="true"
            className="flex h-10 w-10 shrink-0 items-center justify-center rounded-full bg-red-50 text-red-600"
          >
            <TriangleAlert className="h-5 w-5" />
          </span>
          <p className="pt-1">
            {what} akan dihapus <b>permanen</b> dari VM dan tidak bisa dikembalikan.
          </p>
        </div>
      ) : (
        <div className="flex gap-3">
          <span
            aria-hidden="true"
            className="flex h-10 w-10 shrink-0 items-center justify-center rounded-full bg-sky-50 text-sky-700"
          >
            <RotateCcw className="h-5 w-5" />
          </span>
          <div className="pt-1">
            <p>
              {what} akan dipindahkan ke <b>Tempat Sampah</b> di VM ini. Anda bisa memulihkannya
              lewat tombol Sampah selama {retentionDays} hari.
            </p>
            <p className="mt-2 text-xs text-slate-500">
              Ruang disk baru lega setelah Tempat Sampah dikosongkan atau masa simpan habis.
            </p>
          </div>
        </div>
      )}

      <label className="mt-4 flex items-start gap-2 text-sm">
        <input
          type="checkbox"
          className="mt-1"
          checked={permanent}
          onChange={(e) => {
            setPermanent(e.target.checked);
            setTyped('');
          }}
        />
        <span>Hapus permanen (langsung hilang, tidak lewat Tempat Sampah)</span>
      </label>

      {permanent && requireText && (
        <div className="mt-4">
          <Input
            label={`Ketik "${requireText}" untuk melanjutkan`}
            value={typed}
            onChange={(e) => setTyped(e.target.value)}
            autoComplete="off"
          />
        </div>
      )}
    </Modal>
  );
}

/**
 * Dialog hapus File Manager. Bawaannya memindah ke Tempat Sampah (aman, tanpa ketik apa pun);
 * "Hapus permanen" harus dicentang dan, untuk folder atau banyak item, dikonfirmasi dengan mengetik.
 * Dipasang hanya saat terbuka sehingga isiannya selalu mulai dari awal.
 */
export function DeleteDialog({ names, ...rest }: DeleteDialogProps) {
  return names && names.length > 0 ? <Body names={names} {...rest} /> : null;
}
