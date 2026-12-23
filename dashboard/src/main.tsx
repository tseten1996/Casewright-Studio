// Keep the chart primitives in the offline bundle even before the first data panel ships.
export * from '@/components/ui/chart';
import { createRoot } from 'react-dom/client';
import { ArrowLeft, Activity, ListChecks, Plug } from 'lucide-react';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs';
import { ConnectionsTab } from '@/features/connections/ConnectionsTab';
import { Card, CardTitle } from '@/components/ui/card';

const sections = [
  { name: 'Connections', icon: Plug },
  { name: 'Evals', icon: ListChecks },
  { name: 'Activity', icon: Activity },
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
        {sections.map(({ name, icon: Icon }) => (
          <TabsContent key={name} value={name}>
            {name === 'Connections' ? <ConnectionsTab /> : <Card className="items-center gap-3 py-16">
              <Icon className="text-primary" aria-hidden />
              <CardTitle>{name}</CardTitle>
              <p className="text-sm text-muted-foreground">Coming soon</p>
            </Card>}
          </TabsContent>
        ))}
      </Tabs>
    </main>
  );
}

createRoot(document.getElementById('root')!).render(<App />);
