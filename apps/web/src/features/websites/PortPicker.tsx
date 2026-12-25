import { useId } from 'react';
import { portTextProblem, type PortChoice, type PortMode } from './ports';

/** Pilihan port akses web: otomatis, isi sendiri, atau tanpa port tambahan. */
export function PortPicker({
  value,
  onChange,
  autoHint,
  noneHint,
  note,
}: {
  value: PortChoice;
  onChange: (c: PortChoice) => void;
  autoHint: string;
  noneHint: string;
  note?: string | null;
}) {
  const name = useId();
  const problem = portTextProblem(value);
  const option = (mode: PortMode, label: string, hint: string) => (
    <label className="flex items-start gap-2 text-sm">
      <input
        type="radio"
        name={name}
        className="mt-0.5"
        checked={value.mode === mode}
        onChange={() => onChange({ ...value, mode })}
      />
      <span>
        {label}
        <span className="block text-xs text-slate-500">{hint}</span>
      </span>
    </label>
  );
  return (
    <fieldset className="space-y-2 rounded-xl bg-slate-50 p-4">
      <legend className="px-1 text-xs font-medium text-slate-600">Port akses</legend>
      {option('auto', 'Otomatis (disarankan)', autoHint)}
      {option('custom', 'Pilih port sendiri', 'Angka 1024 sampai 65535, mis. 8080.')}
      {value.mode === 'custom' && (
        <div className="pl-6">
          <input
            type="number"
            inputMode="numeric"
            aria-label="Nomor port"
            aria-invalid={!!problem}
            className="h-9 w-32 px-3 font-mono text-sm"
            value={value.text}
            placeholder="8080"
            onChange={(e) => onChange({ mode: 'custom', text: e.target.value })}
          />
          {problem && (
            <p role="alert" className="mt-1 text-xs text-error-fg">
              {problem}
            </p>
          )}
        </div>
      )}
      {option('none', 'Tanpa port tambahan', noneHint)}
      {note && <p className="text-xs text-warning-fg">{note}</p>}
    </fieldset>
  );
}
