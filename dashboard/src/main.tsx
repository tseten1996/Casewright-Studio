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

function App() {
  return (
    <main className="mx-auto max-w-5xl px-4 py-10 sm:px-8">
      <a href="/" className="inline-flex items-center gap-2 text-sm font-medium text-primary hover:underline">
        <ArrowLeft size={16} aria-hidden /> Back to Studio
      </a>
      <h1 className="my-6 text-3xl font-semibold tracking-tight">Dashboard</h1>
      <Tabs defaultValue="Connections" className="gap-5">
        <TabsList aria-label="Dashboard sections">
          {sections.map(({ name }) => <TabsTrigger className="text-muted-foreground" key={name} value={name}>{name}</TabsTrigger>)}
        </TabsList>
        {sections.map(({ name, Panel }) => (
          <TabsContent key={name} value={name}>
            <Panel />
          </TabsContent>
        ))}
      </Tabs>
    </main>
  );
}

createRoot(document.getElementById('root')!).render(<App />);
