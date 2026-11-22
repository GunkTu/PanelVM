import { useMutation, useQuery } from '@tanstack/react-query';
import { useEffect, useState } from 'react';
import { Button, Modal } from '../../components';
import { api } from '../../lib/api';
import { formatTime } from '../../lib/format';
import { useMe } from '../auth/AuthContext';
import { RichText } from './richText';

interface Item {
  id: string;
  title: string;
  body: string;
  createdAt: number;
  viewsLeft: number;
}

function readFlag(key: string): boolean {
  try {
    return sessionStorage.getItem(key) === '1';
  } catch {
    return false;
  }
}
function writeFlag(key: string): void {
  try {
    sessionStorage.setItem(key, '1');
  } catch {
    // penyimpanan tidak tersedia: jendela bisa muncul lagi setelah muat ulang, tetapi server tetap membatasi jumlahnya
  }
}

/**
 * Jendela "Info pembaruan" saat login. Tampil sekali per sesi login (penanda di sessionStorage, terikat ke token
 * sesi); server yang membatasi jumlah tampilan per pengguna dan mengingat pilihan "jangan tampilkan lagi".
 */
export function AnnouncementGate() {
  const { csrfToken } = useMe();
  const flagKey = `panelvm.ann.${csrfToken.slice(0, 24)}`;
  const [already] = useState(() => readFlag(flagKey));
  const [closed, setClosed] = useState(false);

  const pending = useQuery({
    queryKey: ['announcements-pending'],
    enabled: !already,
    staleTime: Infinity,
    retry: false,
    queryFn: () => api<{ items: Item[] }>('/api/announcements/pending'),
  });
  const seen = useMutation({
    mutationFn: (ids: string[]) =>
      api('/api/announcements/seen', { method: 'POST', body: { ids } }),
  });
  const dismiss = useMutation({
    mutationFn: async (ids: string[]) => {
      for (const id of ids)
        await api(`/api/announcements/${id}/dismiss`, { method: 'POST', body: {} });
    },
  });

  const items = pending.data?.items ?? [];
  const show = !already && !closed && items.length > 0;

  // Catat tampilan tepat satu kali saat jendela pertama kali muncul.
  const ids = items.map((i) => i.id).join(',');
  useEffect(() => {
    if (!show) return;
    writeFlag(flagKey);
    seen.mutate(ids.split(','));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [show, ids, flagKey]);

  if (!show) return null;
  const close = () => setClosed(true);
  return (
    <Modal
      open
      wide
      title={items.length > 1 ? 'Info pembaruan' : items[0]!.title}
      onClose={close}
      footer={
        <>
          <Button
            variant="ghost"
            onClick={() => {
              dismiss.mutate(items.map((i) => i.id));
              close();
            }}
          >
            Jangan tampilkan lagi
          </Button>
          <Button onClick={close}>Mengerti</Button>
        </>
      }
    >
      <div className="flex flex-col gap-6">
        {items.map((i) => (
          <article key={i.id}>
            {items.length > 1 && <h2 className="text-base font-semibold text-navy">{i.title}</h2>}
            <p className="mb-2 text-xs text-slate-500">{formatTime(i.createdAt)}</p>
            <RichText text={i.body} />
          </article>
        ))}
      </div>
    </Modal>
  );
}
