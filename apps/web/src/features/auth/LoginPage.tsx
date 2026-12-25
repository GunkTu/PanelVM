import { useMutation, useQueryClient } from '@tanstack/react-query';
import { useState, type FormEvent } from 'react';
import { Navigate, useNavigate, useSearchParams } from 'react-router-dom';
import { Eye, EyeOff, Lock, Mail } from 'lucide-react';
import { Button, Input } from '../../components';
import { api, setCsrfToken } from '../../lib/api';
import type { Stage } from '../../lib/types';
import { AuthShell } from './AuthShell';
import { useMeQuery } from './AuthContext';
import { goToGoogle, googleMessage, useGoogleEnabled } from './google';

export function LoginPage() {
  const qc = useQueryClient();
  const nav = useNavigate();
  const { data: me } = useMeQuery();
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [show, setShow] = useState(false);
  const [params] = useSearchParams();
  const googleCode = params.get('google');
  const notice = googleMessage(googleCode);
  const googleEnabled = useGoogleEnabled();
  const google = useMutation({ mutationFn: () => goToGoogle('/api/auth/google/login') });

  const login = useMutation({
    mutationFn: () =>
      api<{ stage: Stage; csrfToken: string }>('/api/auth/login', {
        method: 'POST',
        body: { email, password },
      }),
    onSuccess: async (r) => {
      setCsrfToken(r.csrfToken);
      await qc.invalidateQueries({ queryKey: ['me'] });
      nav(r.stage === 'pending_setup' ? '/login/2fa-setup' : '/login/2fa', { replace: true });
    },
  });

  // Bila ternyata masih masuk (mis. proses menyambungkan kedaluwarsa), pesannya diteruskan ke Akun Saya.
  if (me?.stage === 'active')
    return <Navigate to={notice ? `/account?google=${googleCode}` : '/'} replace />;

  const submit = (e: FormEvent) => {
    e.preventDefault();
    login.mutate();
  };

  return (
    <AuthShell title="Masuk" subtitle="Gunakan akun yang dibuat admin.">
      {notice && (
        <p
          role="alert"
          className={`mb-4 rounded-lg border px-3 py-2 text-sm ${notice.tone === 'error' ? 'border-red-200 bg-red-50 text-red-900' : 'border-blue-200 bg-blue-50 text-blue-900'}`}
        >
          {notice.text}
        </p>
      )}
      <form onSubmit={submit} className="flex flex-col gap-4">
        <Input
          icon={<Mail className="h-4 w-4" />}
          label="Email"
          type="email"
          autoComplete="username"
          autoFocus
          value={email}
          onChange={(e) => setEmail(e.target.value)}
          required
        />
        <div className="relative">
          <Input
            icon={<Lock className="h-4 w-4" />}
            label="Password"
            type={show ? 'text' : 'password'}
            autoComplete="current-password"
            className="pr-11"
            value={password}
            onChange={(e) => setPassword(e.target.value)}
            required
          />
          <button
            type="button"
            onClick={() => setShow((v) => !v)}
            aria-label={show ? 'Sembunyikan password' : 'Tampilkan password'}
            aria-pressed={show}
            className="absolute top-[1.875rem] right-1.5 flex h-8 w-8 items-center justify-center rounded-md text-slate-500 transition-colors hover:bg-slate-100 hover:text-ink"
          >
            {show ? (
              <EyeOff aria-hidden="true" className="h-4 w-4" />
            ) : (
              <Eye aria-hidden="true" className="h-4 w-4" />
            )}
          </button>
        </div>
        {login.error && (
          <p
            role="alert"
            className="rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-sm text-red-900"
          >
            {login.error.message}
          </p>
        )}
        <Button type="submit" loading={login.isPending} className="mt-1 h-11 w-full">
          Lanjut
        </Button>
      </form>
      {googleEnabled && (
        <div className="mt-5">
          <div aria-hidden="true" className="mb-5 flex items-center gap-3 text-xs text-slate-400">
            <span className="h-px flex-1 bg-slate-200" />
            atau
            <span className="h-px flex-1 bg-slate-200" />
          </div>
          <Button
            variant="ghost"
            className="h-11 w-full"
            loading={google.isPending}
            onClick={() => google.mutate()}
          >
            Masuk dengan Google
          </Button>
          <p className="mt-2 text-center text-xs text-slate-500">
            Untuk akun yang sudah disambungkan. Kode authenticator tetap diminta.
          </p>
          {google.error && (
            <p role="alert" className="mt-2 text-center text-sm text-error-fg">
              {google.error.message}
            </p>
          )}
        </div>
      )}
    </AuthShell>
  );
}
