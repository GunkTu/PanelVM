import { cpSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { migrate, openDb } from '../src/db/index.js';

describe('migrasi 020: sewa per user dipindah ke per VM', () => {
  it('data lama disalin ke tiap VM milik user; pembayaran hanya ke VM tertua (tidak ganda)', () => {
    const src = fileURLToPath(new URL('../src/db/migrations', import.meta.url));
    const old = mkdtempSync(join(tmpdir(), 'mig-'));
    try {
      for (const f of readdirSync(src).filter((x) => x < '020')) cpSync(join(src, f), join(old, f));
      const db = openDb(':memory:');
      migrate(db, old);
      const now = Date.now();
      db.prepare(
        "INSERT INTO users (id, email, password_hash, role, status, created_at) VALUES ('u1','u1@x.id','h','client','active',?)",
      ).run(now);
      const vm = (id: string, createdAt: number) =>
        db
          .prepare(
            `INSERT INTO vms (id, name, host, ssh_port, ssh_user, ssh_private_key_enc, ssh_public_key, status, modules_enabled, created_at)
             VALUES (?, ?, '10.0.0.1', 22, 'root', 'x', 'y', 'unknown', '{}', ?)`,
          )
          .run(id, id, createdAt);
      vm('vm-old', 1000);
      vm('vm-new', 2000);
      for (const v of ['vm-old', 'vm-new'])
        db.prepare(
          "INSERT INTO vm_access (id, user_id, vm_id, role) VALUES (?, 'u1', ?, 'owner')",
        ).run(`acc-${v}`, v);
      db.prepare(
        `INSERT INTO billing_accounts (user_id, started_at, monthly_price, paid_until, created_at, updated_at)
         VALUES ('u1', 1, 5000, 99, ?, ?)`,
      ).run(now, now);
      db.prepare(
        `INSERT INTO billing_payments (id, user_id, paid_at, months, amount, period_from, period_to, created_at)
         VALUES ('p1', 'u1', 1, 2, 10000, 1, 99, ?)`,
      ).run(now);

      expect(migrate(db)).toContain('020_billing_per_vm.sql');

      const rows = db
        .prepare('SELECT vm_id, paid_until, monthly_price FROM vm_billing ORDER BY vm_id')
        .all();
      expect(rows).toEqual([
        { vm_id: 'vm-new', paid_until: 99, monthly_price: 5000 },
        { vm_id: 'vm-old', paid_until: 99, monthly_price: 5000 },
      ]);
      expect(db.prepare('SELECT vm_id, amount FROM vm_billing_payments').all()).toEqual([
        { vm_id: 'vm-old', amount: 10000 },
      ]);
      expect(db.prepare('SELECT name FROM billing_profiles ORDER BY id').all()).toEqual([
        { name: 'TRIAL' },
        { name: '1 BULAN' },
        { name: '2 BULAN' },
      ]);
      expect(
        db.prepare("SELECT name FROM sqlite_master WHERE name = 'billing_accounts'").get(),
      ).toBeUndefined();
    } finally {
      rmSync(old, { recursive: true, force: true });
    }
  });
});
