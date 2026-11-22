import { useMutation, useQueryClient } from '@tanstack/react-query';
import { useState, type FormEvent } from 'react';
import { Navigate, useNavigate } from 'react-router-dom';
import { Eye, EyeOff, Lock, Mail } from 'lucide-react';
import { Button, Input } from '../../components';
import { api, setCsrfToken } from '../../lib/api';
import type { Stage } from '../../lib/types';
import { AuthShell } from './AuthShell';
import { useMeQuery } from './AuthContext';

export function LoginPage() {
  const qc = useQueryClient();
  const nav = useNavigate();
  const { data: me } = useMeQuery();
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [show, setShow] = useState(false);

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

  if (me?.stage === 'active') return <Navigate to="/" replace />;

  const submit = (e: FormEvent) => {
    e.preventDefault();
    login.mutate();
  };

  return (
    <AuthShell title="Masuk" subtitle="Gunakan akun yang dibuat admin.">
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
            className="absolute top-[1.875rem] right-1.5 flex h-8 w-8 items-center justify-center rounded-md text-slate-500 transition-colors hover:bg-slate-100 hover:text-navy"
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
    </AuthShell>
  );
}
