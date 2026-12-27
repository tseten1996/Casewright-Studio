import { createRoot } from 'react-dom/client';
import { Logo } from '@/components/Logo';
import { ThemeToggle } from '@/components/ThemeToggle';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs';
import { EvalsTab } from '@/features/evals/EvalsTab';
import { ConnectionsTab } from '@/features/connections/ConnectionsTab';
import { ActivityTab } from '@/features/activity/ActivityTab';
import { RunsTab } from '@/features/runs/RunsTab';
import { CoverageTab } from '@/features/coverage/CoverageTab';

const sections = [
  { name: 'Evals', Panel: EvalsTab },
  { name: 'Activity', Panel: ActivityTab },
  { name: 'Runs', Panel: RunsTab },
  { name: 'Coverage', Panel: CoverageTab },
  { name: 'Connections', Panel: ConnectionsTab },
];

function App() {
  return (
    <>
      {/* Keep the bar in step with .bar and .views in web/style.css. */}
      <header className="glass-strong sticky top-0 z-40 flex min-h-12 items-center gap-3 border-b px-4 py-1 min-[1400px]:gap-4">
        <h1 className="sr-only">Dashboard</h1>
        <div className="flex items-center gap-2 font-medium whitespace-nowrap">
          <Logo />
          <span className="max-sm:sr-only">Casewright <span className="font-normal text-muted-foreground">Studio</span></span>
        </div>
        <nav aria-label="Views" className="ml-auto flex items-center gap-3 text-sm font-medium">
          <a href="/" className="inline-flex items-center py-1 pointer-coarse:min-h-11 underline decoration-(--line-2) underline-offset-3 hover:text-primary">Workspace</a>
          <span aria-current="page" className="rounded-md bg-accent px-2 py-1">Dashboard</span>
        </nav>
        <ThemeToggle />
      </header>
      <main>
        <Tabs defaultValue={sections[0].name} className="gap-0">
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
