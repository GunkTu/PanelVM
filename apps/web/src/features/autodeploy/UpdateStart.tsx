import { useQueryClient } from '@tanstack/react-query';
import { ArrowLeft, ShieldCheck } from 'lucide-react';
import { useState } from 'react';
import { Badge, Button, Card, useToast } from '../../components';
import { api } from '../../lib/api';
import { uploadRaw } from '../../lib/upload';
import type { ProjectView, SessionStarted } from './autoDeployApi';
import { initialSource, SourcePicker, sourceStatus, type SourceValue } from './SourcePicker';

/**
 * Langkah pertama pembaruan: pilih versi baru (arsip atau Git). Panel lalu menganalisisnya (hanya membaca) dan
 * membuka tinjauan; belum ada file proyek yang berubah sampai tombol "Perbarui sekarang" ditekan di sana.
 */
export function UpdateStart({
  vmId,
  project,
  onOpen,
  onBack,
}: {
  vmId: string;
  project: ProjectView;
  onOpen: (sessionId: string) => void;
  onBack: () => void;
}) {
  const toast = useToast();
  const qc = useQueryClient();
  const [source, setSource] = useState<SourceValue>(() => initialSource(project.git));
  const [progress, setProgress] = useState<number | null>(null);
  const [busy, setBusy] = useState(false);
  const [touched, setTouched] = useState(false);
  const { ready } = sourceStatus(source);

  const submit = async () => {
    setTouched(true);
    if (!ready) return;
    setBusy(true);
    try {
      const base = `/api/vms/${vmId}/autodeploy/projects/${project.ref}`;
      let started: SessionStarted;
      if (source.mode === 'zip') {
        const q = new URLSearchParams({ filename: source.file!.name });
        started = await uploadRaw<SessionStarted>(
          'POST',
          `${base}/upload?${q.toString()}`,
          source.file!,
          setProgress,
        );
      } else {
        started = await api<SessionStarted>(`${base}/git`, {
          method: 'POST',
          body: { url: source.git.url.trim(), branch: source.git.branch.trim() },
        });
      }
      void qc.invalidateQueries({ queryKey: ['autodeploy-list', vmId] });
      onOpen(started.session.id);
    } catch (e) {
      toast.show('error', (e as Error).message);
    } finally {
      setBusy(false);
      setProgress(null);
    }
  };

  return (
    <div className="space-y-4">
      <div>
        <Button size="sm" variant="subtle" icon={<ArrowLeft />} onClick={onBack}>
          Kembali ke daftar proyek
        </Button>
      </div>

      <Card>
        <div className="flex flex-wrap items-center gap-2">
          <h2 className="text-lg font-semibold text-ink">Perbarui {project.name}</h2>
          <Badge tone="neutral">{project.label}</Badge>
          {project.phpVersion && <Badge tone="neutral">PHP {project.phpVersion}</Badge>}
        </div>
        <p className="mt-1 text-sm text-slate-600">
          Pilih versi baru source code-nya. Panel mengambil dan membacanya dulu, lalu menampilkan
          rencana pembaruan untuk Anda tinjau. Belum ada yang berubah di proyek ini sebelum Anda
          menekan <strong className="font-semibold">Perbarui sekarang</strong>.
        </p>

        <div className="mt-4 flex items-start gap-2 rounded-xl bg-slate-50 p-3 text-sm text-slate-600">
          <ShieldCheck aria-hidden="true" className="mt-0.5 h-4 w-4 shrink-0 text-success-fg" />
          <p>
            Data Anda dijaga: berkas konfigurasi (.env) dan data aplikasi (mis. folder storage,
            unggahan, database SQLite) <strong className="font-semibold">tidak ditimpa</strong>.
            Berkas lama yang tidak ada di versi baru dibiarkan, tidak dihapus. Berkas lain yang
            ingin dilindungi bisa dipilih di langkah berikutnya.
          </p>
        </div>

        <SourcePicker
          className="mt-5"
          idPrefix="update"
          value={source}
          onChange={setSource}
          touched={touched}
          progress={progress}
          zipHint="Cukup berisi kode terbaru; folder vendor dan node_modules tidak perlu disertakan. Berkas .env di arsip tidak disalin."
          gitHint={
            project.git
              ? 'Terisi dari sumber Git terakhir proyek ini. Hanya repositori publik tanpa kredensial.'
              : 'Hanya repositori publik tanpa kredensial. Repositori privat: unggah arsip.'
          }
        />

        <div className="mt-5">
          <Button loading={busy} disabled={touched && !ready} onClick={() => void submit()}>
            Analisis versi baru
          </Button>
        </div>
      </Card>
    </div>
  );
}
