import { Globe, Rocket } from 'lucide-react';
import type { ReactNode } from 'react';
import { useSearchParams } from 'react-router-dom';
import { PageHeader, Tabs } from '../../components';
import { AutoDeployTab } from '../autodeploy/AutoDeployTab';
import { useVmId } from '../layout/useVmId';
import { SitesPage } from '../sites/SitesPage';
import { ProjectsTab } from './ProjectsTab';

type Tab = 'auto' | 'php' | 'node' | 'python';
const TABS: { key: Tab; label: ReactNode }[] = [
  {
    key: 'auto',
    label: (
      <span className="inline-flex items-center gap-1.5">
        <Rocket aria-hidden="true" className="h-3.5 w-3.5" />
        Deploy Otomatis
      </span>
    ),
  },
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
  const tab: Tab = raw === 'php' || raw === 'node' || raw === 'python' ? raw : 'auto';

  return (
    <div>
      <PageHeader
        icon={<Globe className="h-5 w-5" />}
        title="Website"
        description="Kelola situs dan aplikasi di VM ini. Deploy Otomatis mengenali jenis proyeknya sendiri; tab lain untuk pengaturan manual per jenis."
        actions={
          <Tabs<Tab>
            label="Jenis proyek"
            items={TABS}
            value={tab}
            onChange={(t) => setSp({ tab: t }, { replace: true })}
          />
        }
      />
      {tab === 'auto' && <AutoDeployTab vmId={vmId} />}
      {tab === 'php' && <SitesPage embedded />}
      {tab === 'node' && <ProjectsTab runtime="node" vmId={vmId} />}
      {tab === 'python' && <ProjectsTab runtime="python" vmId={vmId} />}
    </div>
  );
}
