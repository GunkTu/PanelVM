import { useQuery } from '@tanstack/react-query';
import { api } from '../../lib/api';

export type CopyKind = 'site' | 'app';
export type CopyStep =
  'periksa' | 'aktif' | 'baca' | 'mulai' | 'berkas' | 'env' | 'database' | 'terapkan';

export interface CopySummary {
  httpStatus: number | null;
  ssl: boolean | null;
  port: number | null;
  warnings: string[];
  appError?: boolean;
  fileBytes: number;
  dbBytes: number;
}

export interface CopyState {
  kind: CopyKind;
  id: string;
  dbChoice: { mode: string; name?: string } | null;
  lastAt: number | null;
  lastOk: boolean | null;
  failedStep: CopyStep | null;
  summary: CopySummary | null;
}

export interface CopyStates {
  configured: boolean;
  approved: boolean;
  items: CopyState[];
}

export interface CopyPlan {
  source: {
    kind: CopyKind;
    id: string;
    title: string;
    domain: string;
    type: 'laravel' | 'php' | 'node' | 'static';
    php: string | null;
    docroot: string;
    start: string;
    webServer: 'nginx' | 'apache' | null;
    rootPath: string;
  };
  awsName: string;
  envPresent: boolean;
  envDb: {
    engine: 'mysql' | 'pgsql' | 'other' | null;
    database: string | null;
    username: string | null;
    host: string | null;
  } | null;
  dbEngine: { flavor: string; version: string; managed: boolean; problem?: string } | null;
  databases: { name: string; sizeBytes: number }[];
  fileBytes: number;
  warnings: string[];
  suggestion: { workers: boolean; database: { mode: 'auto' } };
  previous: CopyState | null;
  /** Keadaan situs ini di AWS, dibaca saat dialog dibuka (hanya baca). Gagal menjangkau AWS tidak menggagalkan dialog. */
  aws: {
    configured: boolean;
    approved: boolean;
    reachable: boolean;
    siteExists: boolean;
    /** Situs ini sedang melayani pengunjung di AWS: menyalin akan menimpa data terbaru di sana. */
    siteActive: boolean;
    activeDomains: string[];
    error: string | null;
  };
}

export interface AwsTarget {
  configured: boolean;
  host?: string;
  port?: number;
  username?: string;
  publicKey?: string;
  hostKeyFingerprint?: string | null;
  hostKeyApproved?: boolean;
  createdAt?: number;
  lastOkAt?: number | null;
}

/** Status salinan terakhir semua situs/aplikasi di satu VM. Hanya untuk admin (endpoint menolak selain admin). */
export function useCopyStates(vmId: string, enabled: boolean) {
  return useQuery({
    queryKey: ['aws-copy', vmId],
    enabled,
    queryFn: () => api<CopyStates>(`/api/vms/${vmId}/aws-copy`),
  });
}
