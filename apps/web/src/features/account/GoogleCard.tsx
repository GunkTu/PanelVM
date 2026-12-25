import { useMutation, useQueryClient } from '@tanstack/react-query';
import { useEffect, useRef, useState, type FormEvent } from 'react';
import { useLocation, useSearchParams } from 'react-router-dom';
import { Badge, Button, Card, ConfirmDialog, Input, useToast } from '../../components';
import { api, ApiError } from '../../lib/api';
import { useMe } from '../auth/AuthContext';
import { goToGoogle, googleMessage, useGoogleEnabled } from '../auth/google';

/** Sambungkan / putuskan akun Google untuk "Masuk dengan Google" (khusus client). */
export function GoogleCard() {
  const { user } = useMe();
  const enabled = useGoogleEnabled();
  const toast = useToast();
  const qc = useQueryClient();
  const location = useLocation();
  const [params, setParams] = useSearchParams();
  const [needPassword, setNeedPassword] = useState(
    () => (location.state as { needPassword?: boolean } | null)?.needPassword === true,
  );
  const [password, setPassword] = useState('');
  const [confirming, setConfirming] = useState(false);
  const announced = useRef(false);

  // Hasil kembali dari Google ditampilkan sekali, lalu dibuang dari alamat.
  const code = params.get('google');
  useEffect(() => {
    if (!code || announced.current) return;
    announced.current = true;
    const m = googleMessage(code);
    if (m) toast.show(m.tone, m.text);
    setParams({}, { replace: true });
  }, [code, toast, setParams]);

  const link = useMutation({
    mutationFn: () => goToGoogle('/api/auth/google/link', needPassword ? { password } : undefined),
    onError: (e: Error) => {
      if (e instanceof ApiError && e.code === 'password_required') setNeedPassword(true);
      else toast.show('error', e.message);
    },
  });
  const unlink = useMutation({
    mutationFn: () => api('/api/auth/google/unlink', { method: 'POST', body: {} }),
    onSuccess: async () => {
      await qc.invalidateQueries({ queryKey: ['me'] });
      setConfirming(false);
      toast.show('success', 'Akun Google diputus. Masuk berikutnya memakai email dan password.');
    },
    onError: (e: Error) => toast.show('error', e.message),
  });

  if (user.role !== 'client' || (!enabled && !user.googleLinked)) return null;

  const submit = (e: FormEvent) => {
    e.preventDefault();
    link.mutate();
  };

  return (
    <Card>
      <div className="mb-1 flex flex-wrap items-center gap-2">
        <h2 className="text-lg font-semibold text-ink">Masuk dengan Google</h2>
        <Badge tone={user.googleLinked ? 'success' : 'neutral'}>
          {user.googleLinked ? 'Tersambung' : 'Belum tersambung'}
        </Badge>
      </div>
      <p className="mb-3 text-sm text-slate-600">
        {user.googleLinked
          ? `Tersambung ke ${user.googleEmail ?? 'akun Google Anda'}. Di halaman masuk, pilih Masuk dengan Google, lalu masukkan kode authenticator.`
          : 'Sambungkan akun Google Anda supaya lain kali tidak perlu mengetik password. Kode authenticator tetap diminta.'}
      </p>
      <p className="mb-4 rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-sm text-amber-900">
        Penting: matikan sinkronisasi akun pada aplikasi authenticator Anda (atau pakai akun lain),
        supaya satu akun Google yang dibobol tidak membuka dua kunci sekaligus. Simpan juga recovery
        code Anda.
      </p>
      {user.googleLinked ? (
        <Button variant="danger-ghost" onClick={() => setConfirming(true)}>
          Putuskan akun Google
        </Button>
      ) : (
        <form onSubmit={submit} className="flex max-w-md flex-col gap-3">
          {needPassword && (
            <Input
              label="Password panel"
              type="password"
              autoComplete="current-password"
              hint="Diminta karena Anda sudah masuk cukup lama."
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              autoFocus
              required
            />
          )}
          <div>
            <Button type="submit" variant="secondary" loading={link.isPending}>
              Sambungkan akun Google
            </Button>
          </div>
        </form>
      )}
      <ConfirmDialog
        open={confirming}
        title="Putuskan akun Google"
        message="Anda tidak bisa lagi masuk dengan Google sampai menyambungkannya kembali."
        confirmLabel="Putuskan"
        loading={unlink.isPending}
        onConfirm={() => unlink.mutate()}
        onCancel={() => setConfirming(false)}
      />
    </Card>
  );
}
