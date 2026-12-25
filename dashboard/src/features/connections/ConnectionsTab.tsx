import { useEffect, useState } from 'react';
import { Alert, AlertDescription } from '@/components/ui/alert';
import { Badge } from '@/components/ui/badge';
import { Card, CardTitle } from '@/components/ui/card';
import { Skeleton } from '@/components/ui/skeleton';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table';
import { getJson } from '@/lib/api';

const labels = {
  configured: 'Configured',
  'not-configured': 'Not configured',
  unavailable: 'Unavailable',
};

type Connection = {
  id: string;
  label: string;
  status: keyof typeof labels;
  reason: string;
  setup: string;
  envVars: string[];
};

export function ConnectionsTab() {
  const [rows, setRows] = useState<Connection[] | 'error' | null>(null);
  useEffect(() => {
    let active = true;
    getJson('/api/dashboard/connections').then(data => {
      const { connections } = data as { connections: Connection[] };
      if (active) setRows(Array.isArray(connections) ? connections : 'error');
    }).catch(() => { if (active) setRows('error'); });
    return () => { active = false; };
  }, []);

  if (!rows) return <Skeleton role="status" aria-label="Loading connections" className="h-64" />;
  if (rows === 'error') return (
    <Alert variant="destructive"><AlertDescription>Could not load connections.</AlertDescription></Alert>
  );

  const unavailable = rows.filter(row => row.status === 'unavailable').map(row => row.label);
  return (
    <Card className="border-b pb-0">
      <div className="px-4">
        <CardTitle><h2>Connections</h2></CardTitle>
        <p className="mt-3 text-lg leading-snug font-medium">
          {rows.filter(row => row.status === 'configured').length} of {rows.length} configured
        </p>
        {unavailable.length > 0 && <p className="text-sm text-muted-foreground">Unavailable: {unavailable.join(', ')}</p>}
      </div>
      <Table aria-label="Connections">
        <TableHeader>
          <TableRow>
            {['Name', 'Status', 'Reason', 'Setup'].map(title => <TableHead key={title}>{title}</TableHead>)}
          </TableRow>
        </TableHeader>
        <TableBody>
          {rows.map(row => (
            <TableRow key={row.id}>
              <TableCell className="font-medium">{row.label}</TableCell>
              <TableCell>
                <Badge variant={row.status === 'configured' ? 'secondary' : row.status === 'unavailable' ? 'destructive' : 'outline'}>
                  {labels[row.status]}
                </Badge>
              </TableCell>
              <TableCell className="min-w-40 whitespace-normal">{row.reason}</TableCell>
              <TableCell className="min-w-64 whitespace-normal">
                {row.setup}
                {row.envVars.map(name => <code className="block font-mono text-xs text-muted-foreground" key={name}>{name}</code>)}
              </TableCell>
            </TableRow>
          ))}
        </TableBody>
      </Table>
    </Card>
  );
}
