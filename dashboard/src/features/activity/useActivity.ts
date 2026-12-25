import { useEffect, useState } from 'react';
import { getJson } from '@/lib/api';
import type { Run } from './metrics';

export type Activity = {
  runs: Run[];
  repairs: { total: number; groups: {
    kind: string; provider: string; accepted: boolean; decision: string | null; count: number;
  }[] };
  proofs: { total: number; byVerdict: Record<string, number>; recent: { created: string; verdict: string }[] };
};

/** Reads activity when a tab opens. Null means loading. */
export function useActivity() {
  const [data, setData] = useState<Activity | 'error' | null>(null);
  useEffect(() => {
    let active = true;
    getJson('/api/dashboard/activity').then(result => {
      if (active) setData(result as Activity);
    }).catch(() => { if (active) setData('error'); });
    return () => { active = false; };
  }, []);
  return data;
}
