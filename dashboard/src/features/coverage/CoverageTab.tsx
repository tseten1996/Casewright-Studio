import { useEffect, useState } from 'react';
import { Alert, AlertDescription } from '@/components/ui/alert';
import { Badge } from '@/components/ui/badge';
import { Skeleton } from '@/components/ui/skeleton';
import { Breakdown, Empty, Section } from '@/features/activity/ActivityTab';
import { percent } from '@/features/evals/metrics';
import { getJson } from '@/lib/api';

type Scenario = { key: string; title?: string; version?: number; status: string };
type Coverage = {
  coverage: number | null;
  requirements: { key: string; scenarios: { key: string; confidence: string }[]; unverified?: string; missing: string[] }[];
  scenarios: Scenario[];
  duplicates: [string, string][];
  dependencies: { kind: string; key: string; scenarios: string[] }[];
};

/** Text that a person or a file supplied. It can be long, so it wraps. */
function Wrapped({ children }: { children: string }) {
  return <span className="block max-w-prose min-w-48 wrap-anywhere whitespace-normal">{children}</span>;
}

function ScenarioNames({ keys, scenarios }: { keys: string[]; scenarios: Map<string, Scenario> }) {
  if (!keys.length) return 'None';
  return <ul className="grid gap-1">
    {keys.map(key => <li key={key}><Wrapped>{scenarios.get(key)?.title ?? key}</Wrapped></li>)}
  </ul>;
}

function Status({ good, bad, children }: { good: boolean; bad: boolean; children: string }) {
  return <Badge variant={good ? 'secondary' : bad ? 'destructive' : 'outline'}>{children}</Badge>;
}

export function CoverageTab() {
  const [data, setData] = useState<Coverage | 'error' | null>(null);
  useEffect(() => {
    let active = true;
    getJson('/api/dashboard/coverage').then(result => {
      if (active) setData(result as Coverage);
    }).catch(() => { if (active) setData('error'); });
    return () => { active = false; };
  }, []);

  if (!data) return <Skeleton role="status" aria-label="Loading coverage" className="h-64" />;
  if (data === 'error') return (
    <Alert variant="destructive"><AlertDescription>Could not load coverage.</AlertDescription></Alert>
  );

  const { coverage, requirements, duplicates, dependencies } = data;
  const scenarios = new Map(data.scenarios.map(scenario => [scenario.key, scenario]));
  const names = (keys: string[]) => <ScenarioNames keys={keys} scenarios={scenarios} />;
  const verified = requirements.filter(({ unverified }) => !unverified).length;
  const passing = data.scenarios.filter(({ status }) => status === 'passing').length;
  return <div className="divide-y border-b border-glass-line">
    <Section title="Requirements" total={requirements.length}
      answer={coverage !== null && `${verified} of ${requirements.length} proven by a current passing scenario (${percent(coverage)})`}>
      {requirements.length ? <div className="-mx-4">
        <Breakdown title="Requirements" headers={['Requirement', 'Status', 'Cases not found', 'Scenarios']}
          rows={requirements.map(({ key, unverified, missing, scenarios }) => [
            <Wrapped>{key}</Wrapped>,
            <Status good={!unverified} bad={unverified === 'failing'}>{unverified ? `Unverified: ${unverified}` : 'Verified'}</Status>,
            missing.join(', ') || 'None',
            names(scenarios.map(({ key }) => key)),
          ])} />
      </div> : <Empty>No requirements yet. Save a project with a requirement in Studio.</Empty>}
    </Section>
    <div className="grid grid-cols-1 divide-y lg:grid-cols-2 lg:divide-x lg:divide-y-0">
      <Section title="Scenarios" total={scenarios.size}
        answer={scenarios.size > 0 && `${passing} of ${scenarios.size} passing and current`}>
        {scenarios.size ? <div className="-mx-4">
          <Breakdown title="Scenarios" headers={['Scenario', 'Version', 'Status']}
            rows={data.scenarios.map(({ key, title, version, status }) => [
              <Wrapped>{title ?? key}</Wrapped>, version,
              <Status good={status === 'passing'} bad={status === 'failing'}>{status}</Status>,
            ])} />
        </div> : <Empty>No saved scenarios.</Empty>}
      </Section>
      <Section title="Duplicate scenarios" total={duplicates.length}>
        {duplicates.length ? <div className="-mx-4">
          <Breakdown title="Duplicate scenarios" headers={['Scenario', 'Same checks as']}
            rows={duplicates.map(([first, copy]) => [names([first]), names([copy])])} />
        </div> : <Empty>No duplicate scenarios.</Empty>}
      </Section>
    </div>
    <Section title="Dependencies" total={dependencies.length}>
      {dependencies.length ? <div className="-mx-4">
        <Breakdown title="Dependencies" headers={['Kind', 'Name', 'Scenarios']}
          rows={dependencies.map(({ kind, key, scenarios }) => [kind.replace('_', ' '), <Wrapped>{key}</Wrapped>, names(scenarios)])} />
      </div> : <Empty>No indexed endpoints, agents or tools.</Empty>}
    </Section>
  </div>;
}
