import { useCallback, useEffect, useState } from 'react';
import { getActiveConversion, getStableBalanceSnapshot } from '../services/stableBalanceService';
import { subscribeToSparkEvents } from '../services/sparkService';
import type { StableOperation } from '../services/stableBalanceModel';

interface CachedStableState {
  operation: StableOperation | null;
  dollars: bigint;
  bitcoin: bigint;
  fetchedAt: number;
}

const SHARED_FRESH_MS = 2000;
let sharedStableCache: CachedStableState | null = null;
let sharedInFlight: Promise<CachedStableState> | null = null;

async function fetchSharedStableState(force: boolean): Promise<CachedStableState> {
  if (!force && sharedStableCache && Date.now() - sharedStableCache.fetchedAt < SHARED_FRESH_MS) {
    return sharedStableCache;
  }
  if (!sharedInFlight) {
    sharedInFlight = Promise.all([getActiveConversion(), getStableBalanceSnapshot()])
      .then(([operation, snapshot]) => {
        const next: CachedStableState = {
          operation,
          dollars: snapshot.dollars,
          bitcoin: snapshot.bitcoin,
          fetchedAt: Date.now(),
        };
        sharedStableCache = next;
        return next;
      })
      .finally(() => {
        sharedInFlight = null;
      });
  }
  return sharedInFlight;
}

export function useStableBalance() {
  const [bitcoinBalance, setBitcoinBalance] = useState<bigint | null>(() => sharedStableCache?.bitcoin ?? null);
  const [balance, setBalance] = useState<bigint | null>(() => sharedStableCache?.dollars ?? null);
  const [operation, setOperation] = useState<StableOperation | null>(() => sharedStableCache?.operation ?? null);
  const [error, setError] = useState('');
  const [revision, setRevision] = useState(0);
  const refresh = useCallback(() => {
    sharedStableCache = null;
    setRevision(r => r + 1);
  }, []);
  useEffect(() => {
    let live = true;
    let running = false;
    const load = async (force = false) => {
      if (running) return;
      running = true;
      try {
        const state = await fetchSharedStableState(force);
        if (live) {
          setOperation(state.operation);
          setBalance(state.dollars);
          setBitcoinBalance(state.bitcoin);
          setError('');
        }
      } catch {
        if (live) setError('Dollar balance unavailable');
      } finally { running = false; }
    };
    void load(revision > 0);
    const interval = setInterval(() => { if (!document.hidden) void load(true); }, 30000);
    const stop = subscribeToSparkEvents(event => { if (['paymentSucceeded', 'paymentMetadataUpdated'].includes(event.type)) void load(true); });
    return () => { live = false; clearInterval(interval); stop(); };
  }, [revision]);
  return { balance, bitcoinBalance, operation, error, refresh };
}
