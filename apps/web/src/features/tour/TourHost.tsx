import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useState } from 'react';
import { useLocation, useNavigate } from 'react-router-dom';
import { api } from '../../lib/api';
import type { Me, Vm } from '../../lib/types';
import { useMe } from '../auth/AuthContext';
import { buildSteps, type TourStep } from './steps';
import { Tour } from './Tour';

/**
 * Tutorial pengenalan: terbuka sendiri sekali untuk client yang belum pernah melihatnya, dan bisa diulang siapa pun
 * lewat tombol tanda tanya. Selesai atau dilewati dicatat di server, jadi tidak muncul lagi di perangkat lain.
 */
export function TourHost({
  open,
  onOpenChange,
  vmId,
  setMenuOpen,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  vmId: string | undefined;
  setMenuOpen: (open: boolean) => void;
}) {
  const { user } = useMe();
  const qc = useQueryClient();
  const nav = useNavigate();
  const { pathname, search } = useLocation();
  const [closed, setClosed] = useState(false);
  const firstTime = user.role === 'client' && !user.tourDone && !closed;

  const vms = useQuery({
    queryKey: ['vms'],
    enabled: open || firstTime,
    queryFn: () => api<{ items: Vm[] }>('/api/vms'),
  });
  const ready = !!vms.data;

  useEffect(() => {
    if (!firstTime || open || !ready) return;
    // Tunggu jendela "Info pembaruan" (bila ada) ditutup dulu supaya tidak bertumpuk.
    const timer = setInterval(() => {
      if (qc.isFetching({ queryKey: ['announcements-pending'] })) return;
      if (document.querySelector('[role="dialog"]')) return;
      onOpenChange(true);
    }, 500);
    return () => clearInterval(timer);
  }, [firstTime, open, ready, qc, onOpenChange]);

  const done = useMutation({
    mutationFn: () => api('/api/auth/tour', { method: 'POST', body: {} }),
    onSuccess: () =>
      qc.setQueryData<Me | null>(['me'], (me) =>
        me ? { ...me, user: { ...me.user, tourDone: true } } : me,
      ),
  });

  if (!open || !vms.data) return null;

  const vm = vms.data.items.find((v) => v.id === vmId) ?? vms.data.items[0] ?? null;
  const show = (step: TourStep) => {
    setMenuOpen(!!step.sidebar);
    if (step.path && step.path !== `${pathname}${search}`) nav(step.path);
  };
  const close = () => {
    setClosed(true);
    setMenuOpen(false);
    onOpenChange(false);
    if (!user.tourDone) done.mutate();
  };

  return <Tour steps={buildSteps(vm)} onStep={show} onClose={close} />;
}
