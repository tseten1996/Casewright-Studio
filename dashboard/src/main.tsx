import { createRoot } from 'react-dom/client';
import { ArrowLeft } from 'lucide-react';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs';
import { EvalsTab } from '@/features/evals/EvalsTab';
import { ConnectionsTab } from '@/features/connections/ConnectionsTab';
import { ActivityTab } from '@/features/activity/ActivityTab';

const sections = [
  { name: 'Connections', Panel: ConnectionsTab },
  { name: 'Evals', Panel: EvalsTab },
  { name: 'Activity', Panel: ActivityTab },
];

const frame = 'mx-auto max-w-312 px-3 sm:px-5 lg:px-8';

function App() {
  return (
    <>
      <header className="border-b bg-card">
        <div className={`${frame} flex h-14 items-center justify-between gap-4`}>
          <div className="flex items-center gap-2 text-base font-bold tracking-tight">
            <svg className="size-7" viewBox="0 0 34 34" fill="none" aria-hidden>
              <rect width="34" height="34" rx="10" fill="#086651" />
              <path d="m8 16 7 7 11-13" stroke="#A7F5BF" strokeWidth="3.5" strokeLinecap="round" strokeLinejoin="round" />
              <path d="m17 26 6-7" stroke="white" strokeWidth="2" strokeLinecap="round" />
            </svg>
            <span>Casewright <span className="font-normal text-muted-foreground">Studio</span></span>
          </div>
          <a href="/" className="inline-flex items-center gap-2 text-sm font-semibold text-primary hover:underline">
            <ArrowLeft size={16} aria-hidden /> Back to Studio
          </a>
        </div>
      </header>
      <main className={`${frame} py-4`}>
        <h1 className="mb-3 text-2xl font-bold tracking-tight">Dashboard</h1>
        <Tabs defaultValue="Connections" className="gap-4">
          <TabsList aria-label="Dashboard sections">
            {sections.map(({ name }) => <TabsTrigger key={name} value={name}>{name}</TabsTrigger>)}
          </TabsList>
          {sections.map(({ name, Panel }) => (
            <TabsContent key={name} value={name}>
              <Panel />
            </TabsContent>
          ))}
        </Tabs>
      </main>
    </>
  );
}

createRoot(document.getElementById('root')!).render(<App />);
