-- Jenis guest Proxmox yang ditautkan ke VM panel: 'qemu' (VM) atau 'lxc' (container/CT). Menentukan path API untuk tombol daya.
-- CT tidak punya template VM, jadi template_vmid diisi 0.
ALTER TABLE vm_proxmox ADD COLUMN kind TEXT NOT NULL DEFAULT 'qemu' CHECK (kind IN ('qemu', 'lxc'));
