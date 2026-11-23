import { Globe } from 'lucide-react';
import { useSearchParams } from 'react-router-dom';
import { PageHeader, Tabs } from '../../components';
import { useVmId } from '../layout/useVmId';
import { SitesPage } from '../sites/SitesPage';
import { ProjectsTab } from './ProjectsTab';

type Tab = 'php' | 'node' | 'python';
const TABS: { key: Tab; label: string }[] = [
  { key: 'php', label: 'Proyek PHP' },
  { key: 'node', label: 'Proyek Node.js' },
  { key: 'python', label: 'Proyek Python' },
];

/**
 * Pusat pengelolaan website: satu tab per jenis proyek, masing-masing dengan form dan pengaturan yang sesuai
 * (PHP: Laravel, PHP biasa, atau statis; Node.js; Python).
 */
export function WebsitePage() {
  const vmId = useVmId();
  const [sp, setSp] = useSearchParams();
  const raw = sp.get('tab');
  const tab: Tab = raw === 'node' || raw === 'python' ? raw : 'php';

  return (
    <div>
      <PageHeader
        icon={<Globe className="h-5 w-5" />}
        title="Website"
        description="Kelola situs dan aplikasi di VM ini. Pilih jenis proyeknya; tiap jenis punya form dan pengaturan sendiri."
        actions={
          <Tabs<Tab>
            label="Jenis proyek"
            items={TABS}
            value={tab}
            onChange={(t) => setSp({ tab: t }, { replace: true })}
          />
        }
      />
      {tab === 'php' && <SitesPage embedded />}
      {tab === 'node' && <ProjectsTab runtime="node" vmId={vmId} />}
      {tab === 'python' && <ProjectsTab runtime="python" vmId={vmId} />}
    </div>
  );
}
