import { useQuery } from '@tanstack/react-query';
import { api } from '../../lib/api';
import type { Vm } from '../../lib/types';

/** Tautan http://IP-VM:port. Alamat VM diambil dari data VM yang sudah dimuat panel. */
export function PortLink({ vmId, port }: { vmId: string; port: number }) {
  const vm = useQuery({ queryKey: ['vm', vmId], queryFn: () => api<Vm>(`/api/vms/${vmId}`) });
  const host = vm.data?.host;
  if (!host) return <span className="font-mono text-xs text-slate-500">port {port}</span>;
  return (
    <a
      href={`http://${host}:${port}`}
      target="_blank"
      rel="noopener noreferrer"
      className="font-mono text-xs font-medium text-info-fg hover:underline"
    >
      {host}:{port}
    </a>
  );
}
