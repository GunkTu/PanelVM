import type { ReactNode } from 'react';

/**
 * Format teks pengumuman yang sederhana dan aman: "## judul bagian", daftar dengan "- " atau "* ", "**tebal**",
 * dan paragraf dipisah baris kosong. Dirender sebagai elemen React (bukan HTML mentah), jadi tag apa pun yang
 * diketik admin tampil sebagai teks biasa.
 */
export type Block =
  { type: 'h'; text: string } | { type: 'p'; text: string } | { type: 'ul'; items: string[] };

export function parseBody(src: string): Block[] {
  const blocks: Block[] = [];
  let para: string[] = [];
  let list: string[] | null = null;
  const flushPara = () => {
    if (para.length) blocks.push({ type: 'p', text: para.join(' ') });
    para = [];
  };
  const flushList = () => {
    if (list && list.length) blocks.push({ type: 'ul', items: list });
    list = null;
  };
  for (const raw of src.replace(/\r\n/g, '\n').split('\n')) {
    const line = raw.trim();
    const bullet = /^[-*]\s+(.*)$/.exec(line);
    const heading = /^##\s+(.*)$/.exec(line);
    if (!line) {
      flushPara();
      flushList();
    } else if (heading) {
      flushPara();
      flushList();
      blocks.push({ type: 'h', text: heading[1]! });
    } else if (bullet) {
      flushPara();
      (list ??= []).push(bullet[1]!);
    } else {
      flushList();
      para.push(line);
    }
  }
  flushPara();
  flushList();
  return blocks;
}

/** Pecah "teks **tebal** teks" menjadi potongan; tanda yang tidak berpasangan dibiarkan apa adanya. */
export function parseInline(text: string): { text: string; bold: boolean }[] {
  const out: { text: string; bold: boolean }[] = [];
  let rest = text;
  for (;;) {
    const m = /\*\*([^*]+)\*\*/.exec(rest);
    if (!m) break;
    if (m.index > 0) out.push({ text: rest.slice(0, m.index), bold: false });
    out.push({ text: m[1]!, bold: true });
    rest = rest.slice(m.index + m[0].length);
  }
  if (rest) out.push({ text: rest, bold: false });
  return out;
}

const Inline = ({ text }: { text: string }) => (
  <>
    {parseInline(text).map((s, i) =>
      s.bold ? (
        <strong key={i} className="font-semibold text-navy">
          {s.text}
        </strong>
      ) : (
        <span key={i}>{s.text}</span>
      ),
    )}
  </>
);

export function RichText({ text }: { text: string }): ReactNode {
  return (
    <div className="flex flex-col gap-2.5 text-sm leading-relaxed text-slate-700">
      {parseBody(text).map((b, i) =>
        b.type === 'h' ? (
          <h3 key={i} className="mt-1 text-sm font-semibold text-navy">
            <Inline text={b.text} />
          </h3>
        ) : b.type === 'ul' ? (
          <ul key={i} className="list-disc space-y-1 pl-5">
            {b.items.map((it, j) => (
              <li key={j}>
                <Inline text={it} />
              </li>
            ))}
          </ul>
        ) : (
          <p key={i}>
            <Inline text={b.text} />
          </p>
        ),
      )}
    </div>
  );
}
