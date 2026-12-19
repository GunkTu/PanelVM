import { describe, expect, it } from 'vitest';
import { explainStatus } from './api';

describe('explainStatus', () => {
  it('tiap kode menyebut apa yang terjadi dan langkah berikutnya', () => {
    for (const s of [403, 404, 413, 429, 500, 502, 503, 504, 418]) {
      const m = explainStatus(s);
      expect(m, String(s)).toContain(String(s));
      expect(m.length, String(s)).toBeGreaterThan(60);
      expect(m, String(s)).not.toMatch(/Terjadi kesalahan\.?$/);
    }
  });

  it('bad gateway menunjuk layanan panel dan Nginx Proxy Manager', () => {
    expect(explainStatus(502)).toContain('systemctl status panelvm');
    expect(explainStatus(502)).toContain('Nginx Proxy Manager');
  });
});
