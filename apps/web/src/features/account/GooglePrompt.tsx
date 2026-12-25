import { useMutation } from '@tanstack/react-query';
import { useState } from 'react';
import { useLocation, useNavigate } from 'react-router-dom';
import { Button, useToast } from '../../components';
import { ApiError } from '../../lib/api';
import { useMe } from '../auth/AuthContext';
import { goToGoogle, useGoogleEnabled } from '../auth/google';

const storageKey = (userId: string) => `panelvm.google-prompt.${userId}`;

function dismissed(key: string): boolean {
  try {
    return localStorage.getItem(key) === '1';
  } catch {
    return false;
  }
}

/** Ajakan bagi client yang belum menyambungkan Google. "Nanti saja" diingat di browser ini. */
export function GooglePrompt() {
  const { user } = useMe();
  const enabled = useGoogleEnabled();
  const toast = useToast();
  const nav = useNavigate();
  const { pathname } = useLocation();
  const key = storageKey(user.id);
  const [hidden, setHidden] = useState(() => dismissed(key));

  const link = useMutation({
    mutationFn: () => goToGoogle('/api/auth/google/link'),
    onError: (e: Error) => {
      if (e instanceof ApiError && e.code === 'password_required')
        nav('/account', { state: { needPassword: true } });
      else toast.show('error', e.message);
    },
  });

  // Di halaman Akun Saya sudah ada kartunya.
  if (!enabled || user.role !== 'client' || user.googleLinked || hidden || pathname === '/account')
    return null;

  const later = () => {
    try {
      localStorage.setItem(key, '1');
    } catch {
      // penyimpanan diblokir: ajakan hanya disembunyikan sampai halaman dimuat ulang
    }
    setHidden(true);
  };

  return (
    <section
      aria-label="Sambungkan akun Google"
      className="flex flex-wrap items-center justify-center gap-x-4 gap-y-2 border-b border-blue-200 bg-blue-50 px-4 py-2.5 text-sm text-blue-900 sm:px-6"
    >
      <p>
        <strong className="font-semibold">Sambungkan akun Google Anda.</strong> Lain kali cukup klik
        Masuk dengan Google lalu masukkan kode authenticator, tanpa password.
      </p>
      <div className="flex gap-2">
        <Button
          variant="secondary"
          size="sm"
          loading={link.isPending}
          onClick={() => link.mutate()}
        >
          Sambungkan Google
        </Button>
        <Button variant="subtle" size="sm" onClick={later}>
          Nanti saja
        </Button>
      </div>
    </section>
  );
}
