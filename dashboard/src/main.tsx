import { createRoot } from 'react-dom/client';
import { ArrowLeft } from 'lucide-react';
import { Logo } from '@/components/Logo';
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
      <header className="border-b">
        <div className={`${frame} flex h-14 items-center justify-between gap-4`}>
          <div className="flex items-center gap-2 text-base font-medium tracking-[-0.3px]">
            <Logo />
            <span>Casewright <span className="font-normal text-muted-foreground">Studio</span></span>
          </div>
          <a href="/" className="inline-flex items-center gap-2 text-sm font-medium underline decoration-input underline-offset-[3px] hover:text-primary">
            <ArrowLeft size={16} aria-hidden /> Back to Studio
          </a>
        </div>
      </header>
      <main className={`${frame} py-4`}>
        <h1 className="mb-3 text-2xl leading-tight font-medium tracking-[-0.5px]">Dashboard</h1>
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
