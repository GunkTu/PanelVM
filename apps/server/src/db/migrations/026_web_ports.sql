-- Port akses tambahan: web bisa dibuka lewat http://IP-VM:<port>, selain lewat domainnya di port 80.
-- sites.listen_port: situs PHP/statis. vm_tasks.public_port: aplikasi Node/Python (diteruskan Nginx ke port internalnya).
ALTER TABLE sites ADD COLUMN listen_port INTEGER;
ALTER TABLE vm_tasks ADD COLUMN public_port INTEGER;
CREATE UNIQUE INDEX sites_vm_listen_port ON sites(vm_id, listen_port) WHERE listen_port IS NOT NULL;
CREATE UNIQUE INDEX vm_tasks_vm_public_port ON vm_tasks(vm_id, public_port) WHERE public_port IS NOT NULL;
