import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type DragEvent,
  type MouseEvent,
} from 'react';
import { useSearchParams } from 'react-router-dom';
import {
  Archive,
  ArrowUp,
  ChevronDown,
  ChevronRight,
  ClipboardPaste,
  Copy,
  Download,
  File as FileIcon,
  FileArchive,
  FileImage,
  FilePlus,
  FileText,
  Folder,
  FolderOpen,
  FolderPlus,
  Home,
  Link2,
  Lock,
  MoreHorizontal,
  PackageOpen,
  Pencil,
  RefreshCw,
  Scissors,
  Settings2,
  Star,
  Trash2,
  Upload,
  X,
} from 'lucide-react';
import {
  Badge,
  Button,
  ButtonAnchor,
  DropdownMenu,
  IconButton,
  Input,
  Modal,
  PageHeader,
  SearchInput,
  Skeleton,
  useToast,
} from '../../components';
import { api, ApiError } from '../../lib/api';
import { formatBytes, formatTime, joinPath, parentPath } from '../../lib/format';
import type { FileEntry } from '../../lib/types';
import { uploadRaw } from '../../lib/upload';
import { useVmId } from '../layout/useVmId';
import { ContextMenu, type MenuItem } from './ContextMenu';
import { ConflictDialog } from './ConflictDialog';
import { DeleteDialog } from './DeleteDialog';
import { TrashDialog } from './TrashDialog';
import { ExtractDialog, ImagePreview, OperationLog, UploadUrlDialog } from './FileDialogs';
import { FileEditor } from './FileEditor';
import { EDIT_LIMIT_BYTES, kindOf } from './fileTypes';
import { UploadTray } from './UploadTray';
import {
  createSpeedMeter,
  uniqueName,
  type Conflict,
  type ConflictChoice,
  type UploadItem,
} from './uploadUtils';

interface Listing {
  path: string;
  truncated: boolean;
  maxUploadBytes?: number;
  trashRetentionDays?: number;
  items: FileEntry[];
}

const QUICK = [
  ['/', 'Root'],
  ['/root', 'Home root'],
  ['/var/www', 'Situs web'],
  ['/etc/nginx', 'Nginx'],
  ['/tmp', 'Sementara'],
] as const;

type SortBy = 'name' | 'size' | 'mtime';
interface Prefs {
  showHidden: boolean;
  sortBy: SortBy;
  desc: boolean;
}
const PREF_KEY = 'panelvm.files.prefs';
const DEFAULT_PREFS: Prefs = { showHidden: false, sortBy: 'name', desc: false };
function loadPrefs(): Prefs {
  try {
    const raw = localStorage.getItem(PREF_KEY);
    if (raw) return { ...DEFAULT_PREFS, ...(JSON.parse(raw) as Partial<Prefs>) };
  } catch {
    // penyimpanan browser tidak tersedia: pakai bawaan
  }
  return DEFAULT_PREFS;
}

type Dialog =
  | { kind: 'mkdir' }
  | { kind: 'newfile' }
  | { kind: 'rename'; entry: FileEntry }
  | { kind: 'chmod'; entry: FileEntry }
  | { kind: 'delete'; names: string[] }
  | { kind: 'trash' }
  | { kind: 'archive'; names: string[] }
  | { kind: 'extract'; name: string }
  | { kind: 'binary'; entry: FileEntry }
  | { kind: 'uploadUrl' }
  | null;

interface Clip {
  mode: 'copy' | 'cut';
  dir: string;
  names: string[];
}

interface MenuState {
  x: number;
  y: number;
  items: MenuItem[];
}

const isTyping = (t: EventTarget | null): boolean => {
  const el = t as HTMLElement | null;
  return !!el && (['INPUT', 'TEXTAREA', 'SELECT'].includes(el.tagName) || el.isContentEditable);
};

function EntryIcon({ e }: { e: FileEntry }) {
  const k = kindOf(e);
  const [Icon, tone] = (
    k === 'dir'
      ? [Folder, 'bg-amber-50 text-amber-500']
      : e.isLink
        ? [Link2, 'bg-slate-100 text-slate-500']
        : k === 'image'
          ? [FileImage, 'bg-emerald-50 text-emerald-600']
          : k === 'archive'
            ? [FileArchive, 'bg-violet-50 text-violet-600']
            : k === 'binary'
              ? [FileIcon, 'bg-slate-100 text-slate-500']
              : [FileText, 'bg-sky-50 text-sky-600']
  ) as [typeof Folder, string];
  return (
    <span
      aria-hidden="true"
      className={`flex h-9 w-9 shrink-0 items-center justify-center rounded-xl ${tone}`}
    >
      <Icon className="h-[1.1rem] w-[1.1rem]" />
    </span>
  );
}

export function FilesPage() {
  const vmId = useVmId();
  const toast = useToast();
  const qc = useQueryClient();
  const [sp, setSp] = useSearchParams();
  const path = sp.get('path') ?? '/var/www';
  const base = `/api/vms/${vmId}/files`;

  const [editing, setEditing] = useState<string | null>(sp.get('edit'));
  const [preview, setPreview] = useState<string | null>(null);
  const [dialog, setDialog] = useState<Dialog>(null);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [clip, setClip] = useState<Clip | null>(null);
  const [menu, setMenu] = useState<MenuState | null>(null);
  const [name, setName] = useState('');
  const [mode, setMode] = useState('');
  const [recursive, setRecursive] = useState(false);
  const [filter, setFilter] = useState('');
  const [prefs, setPrefsState] = useState<Prefs>(loadPrefs);
  const [uploads, setUploads] = useState<UploadItem[]>([]);
  const [conflict, setConflict] = useState<
    | { kind: 'upload'; files: File[]; conflicts: Conflict[] }
    | { kind: 'paste'; clip: Clip; conflicts: Conflict[] }
    | null
  >(null);
  const [dragging, setDragging] = useState(false);
  const [editPath, setEditPath] = useState<string | null>(null);
  const fileInput = useRef<HTMLInputElement>(null);
  const uploadId = useRef(0);
  const aborters = useRef(new Map<number, AbortController>());

  const setPrefs = (p: Partial<Prefs>) =>
    setPrefsState((cur) => {
      const next = { ...cur, ...p };
      try {
        localStorage.setItem(PREF_KEY, JSON.stringify(next));
      } catch {
        // abaikan: pengaturan hanya tidak tersimpan
      }
      return next;
    });

  const list = useQuery({
    queryKey: ['files', vmId, path],
    retry: false,
    queryFn: () => api<Listing>(`${base}/list?path=${encodeURIComponent(path)}`),
  });
  const refresh = useCallback(async () => {
    await qc.invalidateQueries({ queryKey: ['files', vmId] });
    await qc.invalidateQueries({ queryKey: ['file-log', vmId] });
  }, [qc, vmId]);
  const go = (p: string) => {
    setSelected(new Set());
    setFilter('');
    setEditPath(null);
    setSp({ path: p });
  };
  const closeDialog = () => {
    setDialog(null);
    setName('');
  };

  // --- data tampilan: filter, sembunyikan file titik, urutkan (folder selalu di atas) ---
  const items = useMemo(() => {
    const q = filter.trim().toLowerCase();
    const arr = (list.data?.items ?? []).filter(
      (e) =>
        (prefs.showHidden || !e.name.startsWith('.')) && (!q || e.name.toLowerCase().includes(q)),
    );
    const dir = prefs.desc ? -1 : 1;
    return arr.sort((a, b) => {
      if ((a.type === 'dir') !== (b.type === 'dir')) return a.type === 'dir' ? -1 : 1;
      const by =
        prefs.sortBy === 'size'
          ? a.size - b.size
          : prefs.sortBy === 'mtime'
            ? a.mtime - b.mtime
            : a.name.localeCompare(b.name, 'id', { numeric: true });
      return by * dir || a.name.localeCompare(b.name);
    });
  }, [list.data, prefs, filter]);
  const hiddenCount = (list.data?.items ?? []).filter((e) => e.name.startsWith('.')).length;
  const byName = (n: string) => list.data?.items.find((e) => e.name === n);

  const toggle = (n: string) =>
    setSelected((s) => {
      const x = new Set(s);
      if (x.has(n)) x.delete(n);
      else x.add(n);
      return x;
    });
  const allSelected = items.length > 0 && items.every((e) => selected.has(e.name));
  const selectedSize = [...selected].reduce((t, n) => t + (byName(n)?.size ?? 0), 0);

  // --- mutasi ---
  const act = useMutation({
    mutationFn: (v: { endpoint: string; body: unknown; ok: string }) =>
      api(`${base}/${v.endpoint}`, { method: 'POST', body: v.body }),
    onSuccess: async (_r, v) => {
      toast.show('success', v.ok);
      setSelected(new Set());
      closeDialog();
      await refresh();
    },
    onError: (e: Error) => toast.show('error', e.message),
  });

  const paste = useMutation({
    mutationFn: async (v: {
      clip: Clip;
      groups: { conflict: 'auto' | 'rename' | 'replace'; names: string[] }[];
    }) => {
      let total = 0;
      let skipped = 0;
      for (const g of v.groups) {
        if (g.names.length === 0) continue;
        const r = await api<{ items: { from: string; to: string }[]; skipped?: number }>(
          `${base}/paste`,
          {
            method: 'POST',
            body: {
              items: g.names.map((n) => joinPath(v.clip.dir, n)),
              destDir: path,
              mode: v.clip.mode === 'copy' ? 'copy' : 'move',
              conflict: g.conflict,
            },
          },
        );
        total += r.items.length;
        skipped += r.skipped ?? 0;
      }
      return { total, skipped };
    },
    onSuccess: async (r, v) => {
      toast.show(
        r.total === 0 ? 'info' : 'success',
        r.total === 0
          ? 'Tidak ada item yang diproses (semuanya dilewati).'
          : `${r.total} item ${v.clip.mode === 'copy' ? 'disalin' : 'dipindah'} ke ${path}.${r.skipped ? ` ${r.skipped} dilewati.` : ''}`,
      );
      if (v.clip.mode === 'cut') setClip(null);
      await refresh();
    },
    onError: async (e: Error) => {
      toast.show('error', e.message);
      await refresh();
    },
  });

  const extract = useMutation({
    mutationFn: (v: { name: string; destDir: string; intoFolder: boolean; overwrite: boolean }) =>
      api<{ destDir: string }>(`${base}/extract`, {
        method: 'POST',
        body: {
          path: joinPath(path, v.name),
          destDir: v.destDir,
          intoFolder: v.intoFolder,
          overwrite: v.overwrite,
        },
      }),
    onSuccess: async (r, v) => {
      toast.show('success', `${v.name} diekstrak ke ${r.destDir}.`);
      closeDialog();
      await refresh();
    },
    onError: (e: Error) => toast.show('error', e.message),
  });

  const createFile = useMutation({
    mutationFn: (n: string) =>
      api(`${base}/content`, {
        method: 'PUT',
        body: { path: joinPath(path, n), content: '', create: true },
      }),
    onSuccess: async (_r, n) => {
      closeDialog();
      await refresh();
      setEditing(joinPath(path, n));
    },
    onError: (e: Error) => toast.show('error', e.message),
  });

  // Urungkan setelah memindah ke sampah: pulihkan semua id yang baru dibuat (nama bentrok dijelaskan server).
  const undoTrash = async (ids: string[]) => {
    try {
      for (const id of ids) await api(`${base}/trash/restore`, { method: 'POST', body: { id } });
      toast.show(
        'success',
        ids.length === 1 ? 'Item dipulihkan.' : `${ids.length} item dipulihkan.`,
      );
    } catch (e) {
      toast.show(
        'error',
        `${(e as Error).message}\nBuka tombol Sampah untuk melanjutkan pemulihan.`,
      );
    }
    await refresh();
  };

  const removeMany = useMutation({
    mutationFn: async ({ names, permanent }: { names: string[]; permanent: boolean }) => {
      const ids: string[] = [];
      let done = 0;
      for (const n of names) {
        try {
          const r = await api<{ id?: string }>(`${base}/delete`, {
            method: 'POST',
            body: { path: joinPath(path, n), permanent },
          });
          done += 1;
          if (r.id) ids.push(r.id);
        } catch (e) {
          throw new Error(
            `${(e as Error).message}${done > 0 ? ` ${done} item sebelumnya sudah ${permanent ? 'dihapus' : 'dipindahkan ke Tempat Sampah'}.` : ''}`,
            { cause: e },
          );
        }
      }
      return { done, ids, permanent };
    },
    onSuccess: async ({ done, ids, permanent }, { names }) => {
      if (permanent || ids.length === 0) toast.show('success', `${done} item dihapus permanen.`);
      else
        toast.show(
          'success',
          done === 1
            ? `"${names[0]}" dipindahkan ke Tempat Sampah.`
            : `${done} item dipindahkan ke Tempat Sampah.`,
          { label: 'Urungkan', onClick: () => void undoTrash(ids) },
        );
      setSelected(new Set());
      closeDialog();
      await refresh();
    },
    onError: async (e: Error) => {
      toast.show('error', e.message);
      await refresh();
    },
  });

  // --- unggah dari komputer: antrean berurutan, progres + kecepatan per file, bisa dibatalkan ---
  const maxUpload = list.data?.maxUploadBytes ?? 0;
  const patchUpload = useCallback(
    (id: number, patch: Partial<UploadItem>) =>
      setUploads((u) => u.map((x) => (x.id === id ? { ...x, ...patch } : x))),
    [setUploads],
  );
  const runUploads = useCallback(
    async (batch: UploadItem[]) => {
      for (const it of batch) {
        const ctl = aborters.current.get(it.id);
        if (!ctl || ctl.signal.aborted) continue; // dibatalkan saat masih antre
        patchUpload(it.id, { status: 'uploading', loaded: 0, speed: 0 });
        const meter = createSpeedMeter();
        try {
          await uploadRaw(
            'PUT',
            `${base}/upload?path=${encodeURIComponent(joinPath(it.dir, it.name))}&overwrite=${it.overwrite}`,
            it.file,
            (_percent, d) =>
              patchUpload(it.id, { loaded: d.loaded, speed: meter.sample(d.loaded, Date.now()) }),
            ctl.signal,
          );
          patchUpload(it.id, { status: 'done', loaded: it.file.size, speed: 0 });
        } catch (e) {
          if (e instanceof ApiError && e.code === 'aborted')
            patchUpload(it.id, { status: 'cancelled', speed: 0 });
          else
            patchUpload(it.id, {
              status: 'error',
              speed: 0,
              error: (e as Error).message,
              code: e instanceof ApiError ? e.code : undefined,
            });
        } finally {
          aborters.current.delete(it.id);
        }
      }
      await refresh();
    },
    [base, patchUpload, refresh],
  );
  const enqueueUploads = (specs: { file: File; name: string; overwrite: boolean }[]) => {
    if (specs.length === 0) return;
    const batch: UploadItem[] = specs.map((s) => {
      const tooBig = maxUpload > 0 && s.file.size > maxUpload;
      return {
        id: ++uploadId.current,
        file: s.file,
        dir: path,
        name: s.name,
        overwrite: s.overwrite,
        status: tooBig ? 'error' : 'queued',
        loaded: 0,
        speed: 0,
        ...(tooBig
          ? {
              error: `File melebihi batas unggah ${formatBytes(maxUpload)}. Unggah lewat "Dari URL" atau terminal untuk file sebesar ini.`,
              code: 'too_large',
            }
          : {}),
      };
    });
    const runnable = batch.filter((b) => b.status === 'queued');
    for (const b of runnable) aborters.current.set(b.id, new AbortController());
    setUploads((u) => [
      ...(u.some((x) => x.status === 'queued' || x.status === 'uploading') ? u : []),
      ...batch,
    ]);
    void runUploads(runnable);
  };
  const startUploads = (files: File[]) => {
    if (files.length === 0) return;
    const existing = new Map((list.data?.items ?? []).map((e) => [e.name, e]));
    const conflicts: Conflict[] = files
      .filter((f) => existing.has(f.name))
      .map((f) => {
        const e = existing.get(f.name)!;
        return {
          name: f.name,
          isDir: e.type === 'dir',
          existingSize: e.size,
          existingMtime: e.mtime,
          newSize: f.size,
          newMtime: f.lastModified,
          canReplace: e.type !== 'dir',
        };
      });
    if (conflicts.length > 0) setConflict({ kind: 'upload', files, conflicts });
    else enqueueUploads(files.map((file) => ({ file, name: file.name, overwrite: false })));
  };
  const resolveUpload = (files: File[], choices: Record<string, ConflictChoice>) => {
    const taken = new Set((list.data?.items ?? []).map((e) => e.name));
    const clash = new Set(taken);
    const specs: { file: File; name: string; overwrite: boolean }[] = [];
    let skipped = 0;
    for (const file of files) {
      if (!clash.has(file.name)) {
        specs.push({ file, name: file.name, overwrite: false });
        taken.add(file.name);
        continue;
      }
      const c = choices[file.name] ?? 'both';
      if (c === 'skip') skipped += 1;
      else if (c === 'replace') specs.push({ file, name: file.name, overwrite: true });
      else {
        const name = uniqueName(file.name, taken);
        taken.add(name);
        specs.push({ file, name, overwrite: false });
      }
    }
    setConflict(null);
    if (skipped > 0)
      toast.show('info', `${skipped} file dilewati karena sudah ada di folder tujuan.`);
    enqueueUploads(specs);
  };
  const cancelUpload = (id: number) => {
    aborters.current.get(id)?.abort();
    patchUpload(id, { status: 'cancelled', speed: 0 });
  };
  const uploading = uploads.some((u) => u.status === 'uploading' || u.status === 'queued');

  const onDrop = (e: DragEvent) => {
    e.preventDefault();
    setDragging(false);
    const files: File[] = [];
    let skippedFolders = 0;
    for (const it of Array.from(e.dataTransfer.items)) {
      if (it.kind !== 'file') continue;
      const entry = it.webkitGetAsEntry?.();
      if (entry && !entry.isFile) {
        skippedFolders += 1;
        continue;
      }
      const f = it.getAsFile();
      if (f) files.push(f);
    }
    if (skippedFolders > 0)
      toast.show(
        'warning',
        'Folder tidak bisa diunggah langsung. Kompres jadi .zip lalu unggah, kemudian Ekstrak di sini.',
      );
    startUploads(files);
  };

  // --- clipboard ---
  const setClipboard = (m: 'copy' | 'cut', names: string[]) => {
    if (names.length === 0) return;
    setClip({ mode: m, dir: path, names });
    toast.show(
      'info',
      `${names.length} item ${m === 'copy' ? 'disalin' : 'dipotong'}. Buka folder tujuan lalu klik Tempel.`,
    );
  };
  const doPaste = () => {
    if (!clip || paste.isPending) return;
    // Menyalin ke folder yang sama selalu membuat "(salinan)", jadi tidak perlu bertanya.
    const existing = new Map((list.data?.items ?? []).map((e) => [e.name, e]));
    const conflicts: Conflict[] =
      clip.dir === path
        ? []
        : clip.names
            .filter((n) => existing.has(n))
            .map((n) => {
              const e = existing.get(n)!;
              return {
                name: n,
                isDir: e.type === 'dir',
                existingSize: e.size,
                existingMtime: e.mtime,
                canReplace: e.type !== 'dir',
              };
            });
    if (conflicts.length > 0) setConflict({ kind: 'paste', clip, conflicts });
    else paste.mutate({ clip, groups: [{ conflict: 'auto', names: clip.names }] });
  };
  const resolvePaste = (
    c: Clip,
    conflicts: Conflict[],
    choices: Record<string, ConflictChoice>,
  ) => {
    const clash = new Set(conflicts.map((x) => x.name));
    const pick = (v: ConflictChoice) =>
      c.names.filter((n) => clash.has(n) && (choices[n] ?? 'both') === v);
    setConflict(null);
    paste.mutate({
      clip: c,
      groups: [
        { conflict: 'auto', names: c.names.filter((n) => !clash.has(n)) },
        { conflict: 'rename', names: pick('both') },
        { conflict: 'replace', names: pick('replace') },
      ],
    });
  };

  // --- membuka entri: folder = masuk, teks = editor, gambar = pratinjau, arsip = ekstrak, biner = unduh ---
  const open = (e: FileEntry) => {
    const k = kindOf(e);
    if (k === 'dir') return go(joinPath(path, e.name));
    if (k === 'text') return setEditing(joinPath(path, e.name));
    if (k === 'image') return setPreview(joinPath(path, e.name));
    if (k === 'archive') return setDialog({ kind: 'extract', name: e.name });
    setDialog({ kind: 'binary', entry: e });
  };

  const targetsFor = (e: FileEntry): string[] =>
    selected.has(e.name) && selected.size > 1 ? [...selected] : [e.name];

  const entryMenu = (e: FileEntry): MenuItem[] => {
    const k = kindOf(e);
    const t = targetsFor(e);
    const many = t.length > 1;
    const dl = () => {
      window.location.href = `${base}/download?path=${encodeURIComponent(joinPath(path, e.name))}`;
    };
    return [
      {
        key: 'open',
        label: k === 'dir' ? 'Buka folder' : 'Buka',
        icon: <FolderOpen className="h-4 w-4" />,
        onSelect: () => open(e),
      },
      ...(e.type !== 'dir' && k !== 'text' && e.size <= EDIT_LIMIT_BYTES
        ? [
            {
              key: 'edit',
              label: 'Buka sebagai teks',
              icon: <FileText className="h-4 w-4" />,
              onSelect: () => setEditing(joinPath(path, e.name)),
            },
          ]
        : []),
      ...(k === 'archive'
        ? [
            {
              key: 'extract',
              label: 'Ekstrak...',
              icon: <PackageOpen className="h-4 w-4" />,
              onSelect: () => setDialog({ kind: 'extract', name: e.name }),
            },
          ]
        : []),
      ...(e.type !== 'dir'
        ? [{ key: 'dl', label: 'Unduh', icon: <Download className="h-4 w-4" />, onSelect: dl }]
        : []),
      {
        key: 'copy',
        label: many ? `Salin (${t.length})` : 'Salin',
        icon: <Copy className="h-4 w-4" />,
        separator: true,
        onSelect: () => setClipboard('copy', t),
      },
      {
        key: 'cut',
        label: many ? `Potong (${t.length})` : 'Potong',
        icon: <Scissors className="h-4 w-4" />,
        onSelect: () => setClipboard('cut', t),
      },
      {
        key: 'rename',
        label: 'Ganti nama',
        icon: <Pencil className="h-4 w-4" />,
        disabled: many,
        onSelect: () => {
          setName(e.name);
          setDialog({ kind: 'rename', entry: e });
        },
      },
      {
        key: 'archive',
        label: many ? `Arsipkan (${t.length})...` : 'Arsipkan...',
        icon: <Archive className="h-4 w-4" />,
        onSelect: () => {
          setName(`arsip-${Date.now().toString(36)}.tar.gz`);
          setDialog({ kind: 'archive', names: t });
        },
      },
      {
        key: 'chmod',
        label: 'Izin...',
        icon: <Lock className="h-4 w-4" />,
        disabled: many,
        onSelect: () => {
          setMode(e.mode);
          setRecursive(false);
          setDialog({ kind: 'chmod', entry: e });
        },
      },
      {
        key: 'delete',
        label: many ? `Hapus (${t.length})...` : 'Hapus...',
        icon: <Trash2 className="h-4 w-4" />,
        danger: true,
        separator: true,
        onSelect: () => setDialog({ kind: 'delete', names: t }),
      },
    ];
  };

  const backgroundMenu = (): MenuItem[] => [
    {
      key: 'newfolder',
      label: 'Folder baru',
      icon: <FolderPlus className="h-4 w-4" />,
      onSelect: () => {
        setName('');
        setDialog({ kind: 'mkdir' });
      },
    },
    {
      key: 'newfile',
      label: 'File baru',
      icon: <FilePlus className="h-4 w-4" />,
      onSelect: () => {
        setName('');
        setDialog({ kind: 'newfile' });
      },
    },
    {
      key: 'paste',
      label: clip ? `Tempel (${clip.names.length})` : 'Tempel',
      icon: <ClipboardPaste className="h-4 w-4" />,
      disabled: !clip,
      separator: true,
      onSelect: doPaste,
    },
    {
      key: 'up',
      label: 'Unggah dari komputer',
      icon: <Upload className="h-4 w-4" />,
      separator: true,
      onSelect: () => fileInput.current?.click(),
    },
    {
      key: 'upurl',
      label: 'Unggah dari URL / Google Drive',
      icon: <Link2 className="h-4 w-4" />,
      onSelect: () => setDialog({ kind: 'uploadUrl' }),
    },
    {
      key: 'refresh',
      label: 'Muat ulang',
      icon: <RefreshCw className="h-4 w-4" />,
      separator: true,
      onSelect: () => void refresh(),
    },
  ];

  const openMenuAt = (x: number, y: number, itemsList: MenuItem[]) =>
    setMenu({ x, y, items: itemsList });
  const openMenuBelow = (el: HTMLElement, itemsList: MenuItem[]) => {
    const r = el.getBoundingClientRect();
    openMenuAt(r.left, r.bottom + 4, itemsList);
  };
  const onRowContext = (ev: MouseEvent, e: FileEntry) => {
    ev.preventDefault();
    ev.stopPropagation();
    if (!selected.has(e.name)) setSelected(new Set([e.name]));
    openMenuAt(ev.clientX, ev.clientY, entryMenu(e));
  };

  // --- pintasan keyboard (hanya saat tidak mengetik dan tidak ada dialog terbuka) ---
  useEffect(() => {
    const onKey = (ev: KeyboardEvent) => {
      if (isTyping(ev.target) || document.querySelector('[role="dialog"]')) return;
      const mod = ev.ctrlKey || ev.metaKey;
      const names = [...selected];
      if (mod && ev.key.toLowerCase() === 'a') {
        ev.preventDefault();
        setSelected(new Set(items.map((e) => e.name)));
      } else if (mod && ev.key.toLowerCase() === 'c' && names.length) {
        ev.preventDefault();
        setClipboard('copy', names);
      } else if (mod && ev.key.toLowerCase() === 'x' && names.length) {
        ev.preventDefault();
        setClipboard('cut', names);
      } else if (mod && ev.key.toLowerCase() === 'v' && clip) {
        ev.preventDefault();
        doPaste();
      } else if (ev.key === 'Delete' && names.length) {
        ev.preventDefault();
        setDialog({ kind: 'delete', names });
      } else if (ev.key === 'F2' && names.length === 1) {
        ev.preventDefault();
        setName(names[0]!);
        const entry = byName(names[0]!);
        if (entry) setDialog({ kind: 'rename', entry });
      } else if (ev.key === 'Enter' && names.length === 1) {
        const entry = byName(names[0]!);
        if (entry) open(entry);
      } else if (ev.key === 'Backspace' && path !== '/') {
        go(parentPath(path));
      } else if (ev.key === 'Escape') {
        setSelected(new Set());
      }
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selected, items, clip, path, list.data]);

  const crumbs = path.split('/').filter(Boolean);
  const sortIndicator = (k: SortBy) => (prefs.sortBy === k ? (prefs.desc ? ' ↓' : ' ↑') : '');
  const sortBy = (k: SortBy) =>
    setPrefs({ sortBy: k, desc: prefs.sortBy === k ? !prefs.desc : false });

  const settingsMenu = (): MenuItem[] => [
    {
      key: 'hidden',
      label: `${prefs.showHidden ? '✓ ' : ''}Tampilkan file tersembunyi${hiddenCount ? ` (${hiddenCount})` : ''}`,
      onSelect: () => setPrefs({ showHidden: !prefs.showHidden }),
    },
    {
      key: 'sname',
      label: `${prefs.sortBy === 'name' ? '✓ ' : ''}Urutkan: nama`,
      separator: true,
      onSelect: () => setPrefs({ sortBy: 'name' }),
    },
    {
      key: 'ssize',
      label: `${prefs.sortBy === 'size' ? '✓ ' : ''}Urutkan: ukuran`,
      onSelect: () => setPrefs({ sortBy: 'size' }),
    },
    {
      key: 'stime',
      label: `${prefs.sortBy === 'mtime' ? '✓ ' : ''}Urutkan: tanggal diubah`,
      onSelect: () => setPrefs({ sortBy: 'mtime' }),
    },
    {
      key: 'desc',
      label: `${prefs.desc ? '✓ ' : ''}Urutan terbalik`,
      onSelect: () => setPrefs({ desc: !prefs.desc }),
    },
  ];

  const colSpan = 5;
  const dirCount = items.filter((e) => e.type === 'dir').length;
  const fileCount = items.length - dirCount;
  const totalSize = items.reduce((t, e) => t + (e.type === 'dir' ? 0 : e.size), 0);
  return (
    <div>
      <PageHeader
        icon={<FolderOpen className="h-5 w-5" />}
        title="File Manager"
        description="Jelajahi, unggah, edit, salin, dan kelola file di VM ini. Klik file teks untuk langsung mengedit; klik kanan untuk menu lengkap."
      />
      <div className="card p-3 sm:p-4">
        <div className="flex flex-wrap items-center gap-2">
          <IconButton
            size="lg"
            label="Naik satu folder"
            icon={<ArrowUp aria-hidden="true" />}
            disabled={path === '/'}
            onClick={() => go(parentPath(path))}
            className="border border-slate-300 bg-surface shadow-xs"
          />
          {editPath === null ? (
            <nav
              aria-label="Lokasi"
              className="flex min-h-10 min-w-0 flex-1 flex-wrap items-center gap-0.5 rounded-lg border border-slate-200 bg-slate-50 px-3 py-1.5 font-mono text-sm"
            >
              <button
                type="button"
                className="rounded px-1 text-info-fg hover:bg-blue-50 hover:underline"
                aria-label="Folder akar"
                onClick={() => go('/')}
              >
                <Home aria-hidden="true" className="h-4 w-4" />
              </button>
              {crumbs.map((c, i) => (
                <span key={i} className="flex items-center gap-0.5">
                  <ChevronRight aria-hidden="true" className="h-3.5 w-3.5 text-slate-400" />
                  <button
                    type="button"
                    aria-current={i === crumbs.length - 1 ? 'page' : undefined}
                    className={`rounded px-1 hover:bg-blue-50 hover:underline ${i === crumbs.length - 1 ? 'font-semibold text-ink' : 'text-info-fg'}`}
                    onClick={() => go(`/${crumbs.slice(0, i + 1).join('/')}`)}
                  >
                    {c}
                  </button>
                </span>
              ))}
              <button
                type="button"
                aria-label="Ketik path"
                title="Ketik path"
                className="ml-auto rounded p-1 text-slate-400 hover:bg-slate-200 hover:text-ink"
                onClick={() => setEditPath(path)}
              >
                <Pencil aria-hidden="true" className="h-3.5 w-3.5" />
              </button>
            </nav>
          ) : (
            <form
              className="flex min-w-0 flex-1 gap-2"
              onSubmit={(ev) => {
                ev.preventDefault();
                if (editPath.startsWith('/')) go(editPath.replace(/\/+$/, '') || '/');
                else toast.show('error', 'Path harus diawali / (contoh: /var/www).');
              }}
            >
              <input
                aria-label="Path"
                autoFocus
                value={editPath}
                onChange={(e) => setEditPath(e.target.value)}
                onKeyDown={(e) => e.key === 'Escape' && setEditPath(null)}
                className="h-10 min-w-0 flex-1 rounded-lg border border-slate-300 px-3 font-mono text-sm"
              />
              <Button type="submit">Buka</Button>
              <Button variant="ghost" onClick={() => setEditPath(null)}>
                Batal
              </Button>
            </form>
          )}
          <DropdownMenu
            label="Pintasan lokasi"
            items={QUICK.map(([p, t]) => ({
              key: p,
              label: t,
              icon: <Folder />,
              checked: path === p,
              onSelect: () => go(p),
            }))}
            trigger={(tp) => (
              <Button variant="ghost" icon={<Star />} {...tp}>
                Pintasan <ChevronDown aria-hidden="true" className="h-3.5 w-3.5" />
              </Button>
            )}
          />
          <IconButton
            size="lg"
            label="Muat ulang"
            icon={
              <RefreshCw aria-hidden="true" className={list.isFetching ? 'animate-spin' : ''} />
            }
            onClick={() => void refresh()}
          />
          <DropdownMenu
            label="Pengaturan tampilan"
            items={settingsMenu()}
            trigger={(tp) => (
              <IconButton
                size="lg"
                label="Pengaturan tampilan"
                icon={<Settings2 aria-hidden="true" />}
                {...tp}
              />
            )}
          />
        </div>

        <div className="mt-3 flex flex-wrap items-center gap-2 border-t border-slate-100 pt-3">
          <DropdownMenu
            label="Unggah"
            align="start"
            items={[
              {
                key: 'pc',
                label: 'Dari komputer...',
                icon: <Upload />,
                onSelect: () => fileInput.current?.click(),
              },
              {
                key: 'url',
                label: 'Dari URL / Google Drive...',
                icon: <Link2 />,
                onSelect: () => setDialog({ kind: 'uploadUrl' }),
              },
            ]}
            trigger={(tp) => (
              <Button icon={<Upload />} loading={uploading} {...tp}>
                Unggah <ChevronDown aria-hidden="true" className="h-3.5 w-3.5" />
              </Button>
            )}
          />
          <DropdownMenu
            label="Buat baru"
            align="start"
            items={[
              {
                key: 'nf',
                label: 'File baru',
                icon: <FilePlus />,
                onSelect: () => {
                  setName('');
                  setDialog({ kind: 'newfile' });
                },
              },
              {
                key: 'nd',
                label: 'Folder baru',
                icon: <FolderPlus />,
                onSelect: () => {
                  setName('');
                  setDialog({ kind: 'mkdir' });
                },
              },
            ]}
            trigger={(tp) => (
              <Button variant="ghost" icon={<FilePlus />} {...tp}>
                Baru <ChevronDown aria-hidden="true" className="h-3.5 w-3.5" />
              </Button>
            )}
          />
          <input
            ref={fileInput}
            type="file"
            multiple
            hidden
            onChange={(e) => {
              startUploads(Array.from(e.target.files ?? []));
              e.target.value = '';
            }}
          />
          <Button
            variant="ghost"
            icon={<ClipboardPaste />}
            disabled={!clip}
            loading={paste.isPending}
            onClick={doPaste}
            title={clip ? `${clip.names.length} item dari ${clip.dir}` : 'Salin atau potong dulu'}
          >
            Tempel{clip ? ` (${clip.names.length})` : ''}
          </Button>
          <Button
            variant="ghost"
            icon={<Trash2 />}
            onClick={() => setDialog({ kind: 'trash' })}
            title="Lihat item yang dihapus dan pulihkan"
          >
            Sampah
          </Button>
          <SearchInput
            className="ml-auto max-w-56 sm:max-w-64 [&_input]:h-10"
            label="Cari di folder ini"
            placeholder="Cari di folder ini"
            value={filter}
            onChange={setFilter}
          />
        </div>

        {clip && (
          <p className="mt-3 flex flex-wrap items-center gap-2 rounded-lg bg-sky-50 px-3 py-2 text-sm text-sky-900">
            <span>
              {clip.names.length} item {clip.mode === 'copy' ? 'disalin' : 'dipotong'} dari{' '}
              <code>{clip.dir}</code>. Buka folder tujuan lalu klik Tempel (Ctrl+V).
            </span>
            <button
              type="button"
              className="ml-auto inline-flex items-center gap-1 text-xs underline"
              onClick={() => setClip(null)}
            >
              <X aria-hidden="true" className="h-3 w-3" /> Batalkan
            </button>
          </p>
        )}

        {selected.size > 0 && (
          <div className="mt-3 flex flex-wrap items-center gap-2 rounded-lg border border-navy/20 bg-navy/5 px-3 py-2">
            <span className="text-sm font-medium text-ink">
              {selected.size} dipilih{selectedSize > 0 ? ` · ${formatBytes(selectedSize)}` : ''}
            </span>
            <Button
              size="sm"
              variant="ghost"
              icon={<Copy className="h-3.5 w-3.5" />}
              onClick={() => setClipboard('copy', [...selected])}
            >
              Salin
            </Button>
            <Button
              size="sm"
              variant="ghost"
              icon={<Scissors className="h-3.5 w-3.5" />}
              onClick={() => setClipboard('cut', [...selected])}
            >
              Potong
            </Button>
            <Button
              size="sm"
              variant="ghost"
              icon={<Archive className="h-3.5 w-3.5" />}
              onClick={() => {
                setName(`arsip-${Date.now().toString(36)}.tar.gz`);
                setDialog({ kind: 'archive', names: [...selected] });
              }}
            >
              Arsipkan
            </Button>
            <Button
              size="sm"
              variant="danger-ghost"
              icon={<Trash2 className="h-3.5 w-3.5" />}
              onClick={() => setDialog({ kind: 'delete', names: [...selected] })}
            >
              Hapus
            </Button>
            <button
              type="button"
              className="ml-auto text-xs text-slate-600 underline"
              onClick={() => setSelected(new Set())}
            >
              Batal pilih
            </button>
          </div>
        )}
      </div>

      <div
        className={`card relative mt-4 overflow-hidden transition-shadow ${dragging ? 'ring-2 ring-info' : ''}`}
        onContextMenu={(ev) => {
          ev.preventDefault();
          openMenuAt(ev.clientX, ev.clientY, backgroundMenu());
        }}
        onDragOver={(ev) => {
          if (ev.dataTransfer.types.includes('Files')) {
            ev.preventDefault();
            setDragging(true);
          }
        }}
        onDragLeave={(ev) => {
          if (!ev.currentTarget.contains(ev.relatedTarget as Node)) setDragging(false);
        }}
        onDrop={onDrop}
      >
        {dragging && (
          <div className="pointer-events-none absolute inset-3 z-10 flex flex-col items-center justify-center gap-2 rounded-2xl border-2 border-dashed border-info bg-surface/90 text-info-fg animate-fade-in">
            <Upload aria-hidden="true" className="h-8 w-8" />
            <p className="text-lg font-semibold">Lepaskan untuk mengunggah ke {path}</p>
          </div>
        )}
        <div className="overflow-x-auto">
          <table className="w-full text-left text-sm">
            <thead className="border-b border-slate-200 bg-slate-50/80 text-[0.7rem] tracking-wider text-slate-500 uppercase [&_button]:uppercase">
              <tr>
                <th className="w-10 px-4 py-3">
                  <input
                    type="checkbox"
                    aria-label="Pilih semua"
                    checked={allSelected}
                    onChange={() =>
                      setSelected(allSelected ? new Set() : new Set(items.map((e) => e.name)))
                    }
                  />
                </th>
                <th className="px-2 py-3 font-semibold">
                  <button type="button" className="hover:text-ink" onClick={() => sortBy('name')}>
                    Nama{sortIndicator('name')}
                  </button>
                </th>
                <th className="hidden px-4 py-3 font-semibold sm:table-cell">
                  <button type="button" className="hover:text-ink" onClick={() => sortBy('size')}>
                    Ukuran{sortIndicator('size')}
                  </button>
                </th>
                <th className="hidden px-4 py-3 font-semibold lg:table-cell">Izin</th>
                <th className="hidden px-4 py-3 font-semibold md:table-cell">
                  <button type="button" className="hover:text-ink" onClick={() => sortBy('mtime')}>
                    Diubah{sortIndicator('mtime')}
                  </button>
                </th>
                <th className="w-12 px-2 py-3">
                  <span className="sr-only">Menu</span>
                </th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100">
              {list.isLoading &&
                [0, 1, 2, 3].map((i) => (
                  <tr key={i}>
                    <td colSpan={colSpan + 1} className="px-4 py-3">
                      <Skeleton className="h-9" />
                    </td>
                  </tr>
                ))}
              {list.error && (
                <tr>
                  <td
                    colSpan={colSpan + 1}
                    className="px-4 py-10 text-center text-error-fg"
                    role="alert"
                  >
                    {list.error.message}
                  </td>
                </tr>
              )}
              {list.data && items.length === 0 && (
                <tr>
                  <td colSpan={colSpan + 1} className="px-4 py-14">
                    <div className="mx-auto flex max-w-sm flex-col items-center text-center">
                      <span
                        aria-hidden="true"
                        className="flex h-14 w-14 items-center justify-center rounded-2xl bg-slate-100 text-slate-400"
                      >
                        <FolderOpen className="h-7 w-7" />
                      </span>
                      <p className="mt-3 font-medium text-slate-800">
                        {filter
                          ? `Tidak ada yang cocok dengan "${filter}"`
                          : hiddenCount > 0 && !prefs.showHidden
                            ? 'Hanya ada file tersembunyi'
                            : 'Folder ini kosong'}
                      </p>
                      <p className="mt-1 text-sm text-slate-500">
                        {filter
                          ? 'Coba kata kunci lain, atau hapus pencarian.'
                          : hiddenCount > 0 && !prefs.showHidden
                            ? `Ada ${hiddenCount} file tersembunyi. Nyalakan "Tampilkan file tersembunyi" di pengaturan (ikon roda gigi).`
                            : 'Seret file ke sini untuk mengunggah, atau mulai dari tombol di bawah.'}
                      </p>
                      {!filter && !(hiddenCount > 0 && !prefs.showHidden) && (
                        <div className="mt-4 flex flex-wrap justify-center gap-2">
                          <Button
                            icon={<Upload className="h-4 w-4" />}
                            onClick={() => fileInput.current?.click()}
                          >
                            Unggah file
                          </Button>
                          <Button
                            variant="secondary"
                            icon={<FolderPlus className="h-4 w-4" />}
                            onClick={() => {
                              setName('');
                              setDialog({ kind: 'mkdir' });
                            }}
                          >
                            Folder baru
                          </Button>
                        </div>
                      )}
                    </div>
                  </td>
                </tr>
              )}
              {items.map((e) => {
                const cut =
                  clip?.mode === 'cut' && clip.dir === path && clip.names.includes(e.name);
                const sel = selected.has(e.name);
                return (
                  <tr
                    key={e.name}
                    onContextMenu={(ev) => onRowContext(ev, e)}
                    className={`group transition-colors ${sel ? 'bg-blue-50/70' : 'hover:bg-slate-50/80'} ${cut ? 'opacity-50' : ''}`}
                  >
                    <td className="px-4 py-2">
                      <input
                        type="checkbox"
                        aria-label={`Pilih ${e.name}`}
                        checked={sel}
                        onChange={() => toggle(e.name)}
                      />
                    </td>
                    <td className="px-2 py-2">
                      <button
                        type="button"
                        className="flex max-w-full items-center gap-3 text-left"
                        title={kindOf(e) === 'text' ? 'Klik untuk mengedit' : 'Klik untuk membuka'}
                        onClick={(ev) => (ev.ctrlKey || ev.metaKey ? toggle(e.name) : open(e))}
                      >
                        <EntryIcon e={e} />
                        <span className="min-w-0">
                          <span className="block truncate font-medium text-slate-900 group-hover:text-ink">
                            {e.name}
                          </span>
                          <span className="block truncate text-xs text-slate-500 sm:hidden">
                            {e.type === 'dir' ? 'Folder' : formatBytes(e.size)} ·{' '}
                            {formatTime(e.mtime)}
                          </span>
                        </span>
                      </button>
                    </td>
                    <td className="hidden px-4 py-2 text-slate-600 sm:table-cell">
                      {e.type === 'dir' ? '-' : formatBytes(e.size)}
                    </td>
                    <td className="hidden px-4 py-2 font-mono text-xs text-slate-500 lg:table-cell">
                      {e.mode}
                    </td>
                    <td className="hidden px-4 py-2 text-slate-600 md:table-cell">
                      {formatTime(e.mtime)}
                    </td>
                    <td className="px-2 py-2">
                      <button
                        type="button"
                        aria-label={`Menu ${e.name}`}
                        className="rounded-lg p-1.5 text-slate-400 transition hover:bg-slate-100 hover:text-ink focus-visible:opacity-100 lg:opacity-0 lg:group-hover:opacity-100"
                        onClick={(ev) => {
                          if (!selected.has(e.name)) setSelected(new Set([e.name]));
                          openMenuBelow(ev.currentTarget, entryMenu(e));
                        }}
                      >
                        <MoreHorizontal aria-hidden="true" className="h-4 w-4" />
                      </button>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
        {list.data && items.length > 0 && (
          <div className="flex flex-wrap items-center justify-between gap-2 border-t border-slate-100 bg-slate-50/60 px-4 py-2 text-xs text-slate-500">
            <span>
              {dirCount} folder · {fileCount} file
              {totalSize > 0 ? ` · ${formatBytes(totalSize)}` : ''}
            </span>
            <span className="hidden sm:inline">Seret file ke sini untuk mengunggah</span>
          </div>
        )}
      </div>
      {list.data?.truncated && (
        <p className="mt-2">
          <Badge tone="warning">Hanya 5000 item pertama yang ditampilkan.</Badge>
        </p>
      )}
      <p className="mt-2 text-xs text-slate-500">
        Pintasan: Ctrl+C/X/V salin-potong-tempel, Delete hapus, F2 ganti nama, Ctrl+A pilih semua,
        Backspace naik folder.
      </p>

      <OperationLog vmId={vmId} />

      <UploadTray items={uploads} onCancel={cancelUpload} onClear={() => setUploads([])} />
      {conflict && (
        <ConflictDialog
          key={conflict.kind}
          title={conflict.kind === 'upload' ? 'File sudah ada' : 'Nama sudah dipakai di tujuan'}
          conflicts={conflict.conflicts}
          onCancel={() => setConflict(null)}
          onResolve={(choices) =>
            conflict.kind === 'upload'
              ? resolveUpload(conflict.files, choices)
              : resolvePaste(conflict.clip, conflict.conflicts, choices)
          }
        />
      )}

      {menu && (
        <ContextMenu x={menu.x} y={menu.y} items={menu.items} onClose={() => setMenu(null)} />
      )}

      <Modal
        open={dialog?.kind === 'mkdir' || dialog?.kind === 'newfile'}
        title={dialog?.kind === 'newfile' ? 'File baru' : 'Folder baru'}
        onClose={closeDialog}
        footer={
          <>
            <Button variant="ghost" onClick={closeDialog}>
              Batal
            </Button>
            <Button
              loading={act.isPending || createFile.isPending}
              disabled={!name.trim()}
              onClick={() =>
                dialog?.kind === 'newfile'
                  ? createFile.mutate(name.trim())
                  : act.mutate({
                      endpoint: 'mkdir',
                      body: { path: joinPath(path, name.trim()) },
                      ok: `Folder ${name.trim()} dibuat.`,
                    })
              }
            >
              Buat
            </Button>
          </>
        }
      >
        <form
          onSubmit={(ev) => {
            ev.preventDefault();
            if (!name.trim()) return;
            if (dialog?.kind === 'newfile') createFile.mutate(name.trim());
            else
              act.mutate({
                endpoint: 'mkdir',
                body: { path: joinPath(path, name.trim()) },
                ok: `Folder ${name.trim()} dibuat.`,
              });
          }}
        >
          <Input
            label={dialog?.kind === 'newfile' ? 'Nama file' : 'Nama folder'}
            hint={
              dialog?.kind === 'newfile'
                ? 'Contoh: index.html, .env, catatan.txt. File dibuat kosong lalu langsung dibuka di editor.'
                : undefined
            }
            value={name}
            onChange={(e) => setName(e.target.value)}
            autoFocus
          />
        </form>
      </Modal>

      <Modal
        open={dialog?.kind === 'rename'}
        title="Ganti nama"
        onClose={closeDialog}
        footer={
          <>
            <Button variant="ghost" onClick={closeDialog}>
              Batal
            </Button>
            <Button
              loading={act.isPending}
              disabled={!name.trim()}
              onClick={() =>
                dialog?.kind === 'rename' &&
                act.mutate({
                  endpoint: 'rename',
                  body: {
                    from: joinPath(path, dialog.entry.name),
                    to: joinPath(path, name.trim()),
                  },
                  ok: 'Nama diganti.',
                })
              }
            >
              Simpan
            </Button>
          </>
        }
      >
        <form
          onSubmit={(ev) => {
            ev.preventDefault();
            if (dialog?.kind === 'rename' && name.trim())
              act.mutate({
                endpoint: 'rename',
                body: { from: joinPath(path, dialog.entry.name), to: joinPath(path, name.trim()) },
                ok: 'Nama diganti.',
              });
          }}
        >
          <Input
            label="Nama baru"
            value={name}
            onChange={(e) => setName(e.target.value)}
            autoFocus
          />
        </form>
      </Modal>

      <Modal
        open={dialog?.kind === 'chmod'}
        title="Ubah izin"
        onClose={closeDialog}
        footer={
          <>
            <Button variant="ghost" onClick={closeDialog}>
              Batal
            </Button>
            <Button
              loading={act.isPending}
              onClick={() =>
                dialog?.kind === 'chmod' &&
                act.mutate({
                  endpoint: 'chmod',
                  body: { path: joinPath(path, dialog.entry.name), mode, recursive },
                  ok: 'Izin diubah.',
                })
              }
            >
              Terapkan
            </Button>
          </>
        }
      >
        <Input
          label="Izin (oktal)"
          value={mode}
          onChange={(e) => setMode(e.target.value)}
          hint="Contoh: 755 untuk folder, 644 untuk file, 600 untuk rahasia."
        />
        {dialog?.kind === 'chmod' && dialog.entry.type === 'dir' && (
          <label className="mt-3 flex items-center gap-2">
            <input
              type="checkbox"
              checked={recursive}
              onChange={(e) => setRecursive(e.target.checked)}
            />{' '}
            Terapkan ke semua isi folder (rekursif)
          </label>
        )}
      </Modal>

      <Modal
        open={dialog?.kind === 'archive'}
        title="Buat arsip"
        onClose={closeDialog}
        footer={
          <>
            <Button variant="ghost" onClick={closeDialog}>
              Batal
            </Button>
            <Button
              loading={act.isPending}
              disabled={!name.trim()}
              onClick={() =>
                dialog?.kind === 'archive' &&
                act.mutate({
                  endpoint: 'archive',
                  body: {
                    paths: dialog.names.map((n) => joinPath(path, n)),
                    dest: joinPath(path, name.trim()),
                  },
                  ok: `Arsip ${name.trim()} dibuat.`,
                })
              }
            >
              Buat arsip
            </Button>
          </>
        }
      >
        <Input
          label="Nama arsip"
          value={name}
          onChange={(e) => setName(e.target.value)}
          hint="Akhiri dengan .zip, .tar.gz, atau .tgz. Format .zip butuh paket zip di VM (menu Aplikasi, Alat dasar)."
        />
      </Modal>

      <DeleteDialog
        names={dialog?.kind === 'delete' ? dialog.names : null}
        firstIsDir={dialog?.kind === 'delete' && byName(dialog.names[0]!)?.type === 'dir'}
        retentionDays={list.data?.trashRetentionDays ?? 30}
        loading={removeMany.isPending}
        onConfirm={(permanent) =>
          dialog?.kind === 'delete' && removeMany.mutate({ names: dialog.names, permanent })
        }
        onCancel={closeDialog}
      />

      <TrashDialog
        vmId={vmId}
        open={dialog?.kind === 'trash'}
        onClose={closeDialog}
        onChanged={() => void refresh()}
      />

      <ExtractDialog
        archive={dialog?.kind === 'extract' ? dialog.name : null}
        dir={path}
        loading={extract.isPending}
        onClose={closeDialog}
        onExtract={(o) => dialog?.kind === 'extract' && extract.mutate({ name: dialog.name, ...o })}
      />

      <UploadUrlDialog
        vmId={vmId}
        dir={path}
        open={dialog?.kind === 'uploadUrl'}
        onClose={closeDialog}
        onDone={() => void refresh()}
      />

      <Modal
        open={dialog?.kind === 'binary'}
        title={dialog?.kind === 'binary' ? dialog.entry.name : ''}
        onClose={closeDialog}
        footer={
          <>
            <Button variant="ghost" onClick={closeDialog}>
              Tutup
            </Button>
            {dialog?.kind === 'binary' && dialog.entry.size <= EDIT_LIMIT_BYTES && (
              <Button
                variant="ghost"
                onClick={() => {
                  setEditing(joinPath(path, dialog.entry.name));
                  closeDialog();
                }}
              >
                Coba buka sebagai teks
              </Button>
            )}
            {dialog?.kind === 'binary' && (
              <ButtonAnchor
                href={`${base}/download?path=${encodeURIComponent(joinPath(path, dialog.entry.name))}`}
              >
                Unduh
              </ButtonAnchor>
            )}
          </>
        }
      >
        {dialog?.kind === 'binary' && (
          <p>
            File ini ({formatBytes(dialog.entry.size)}) bukan teks biasa atau terlalu besar untuk
            editor, jadi tidak dibuka di browser. Unduh untuk melihat isinya.
          </p>
        )}
      </Modal>

      <ImagePreview vmId={vmId} path={preview} onClose={() => setPreview(null)} />

      {editing && (
        <FileEditor
          vmId={vmId}
          path={editing}
          onClose={() => {
            setEditing(null);
            if (sp.get('edit')) {
              const n = new URLSearchParams(sp);
              n.delete('edit');
              setSp(n);
            }
          }}
        />
      )}
    </div>
  );
}
