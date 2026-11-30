import { keepPreviousData, useInfiniteQuery, useMutation, useQuery, useQueryClient, type QueryClient } from '@tanstack/react-query';
import { api } from './api';
import type { TxDetail, Me, Person, PlatformEnv, AccountsResponse, Budgets, Cashflow, Category, GoalsResponse, Range, RecurringCosts, Summary, TxFacets, TxPage } from './types';

export const useSummary = (range: Range) =>
  useQuery({
    queryKey: ['summary', range],
    queryFn: () => api<Summary>(`/api/summary?range=${range}`),
    staleTime: 60_000,
    placeholderData: keepPreviousData,
  });

export const useAccounts = () =>
  useQuery({ queryKey: ['accounts'], queryFn: () => api<AccountsResponse>('/api/accounts'), staleTime: 60_000 });

export const useBudgets = (month: string) =>
  useQuery({
    queryKey: ['budgets', month],
    queryFn: () => api<Budgets>(`/api/budgets?month=${month}`),
    staleTime: 60_000,
    placeholderData: keepPreviousData,
  });

export const useCashflow = () =>
  useQuery({ queryKey: ['cashflow'], queryFn: () => api<Cashflow>('/api/cashflow'), staleTime: 5 * 60_000 });

export const useRecurringCosts = (month: string) =>
  useQuery({
    queryKey: ['recurring', month],
    queryFn: () => api<RecurringCosts>(`/api/recurring-costs?month=${month}`),
    staleTime: 60_000,
    placeholderData: keepPreviousData,
  });

export const useGoals = () =>
  useQuery({ queryKey: ['goals'], queryFn: () => api<GoalsResponse>('/api/goals'), staleTime: 60_000 });

export const useCategories = (includeDeleted = false) =>
  useQuery({
    queryKey: ['categories', includeDeleted ? 'with-deleted' : 'visible'],
    queryFn: () => api<Category[]>(`/api/categories${includeDeleted ? '?includeDeleted=1' : ''}`),
    staleTime: 60_000,
  });

/** After any category change: everything that shows a category label, bucket or limit must refetch. */
export const invalidateCategoryData = (qc: QueryClient) =>
  Promise.all(['categories', 'budgets', 'transactions', 'transaction', 'recurring', 'cashflow'].map((k) => qc.invalidateQueries({ queryKey: [k] })));

export const useTransactionDetail = (id: string) =>
  useQuery({ queryKey: ['transaction', id], queryFn: () => api<TxDetail>(`/api/transactions/${encodeURIComponent(id)}`), staleTime: 60_000 });

/** `params`: the API query string of the active filters (see apiParams in txFilters.ts). */
export const useTransactions = (params: string) =>
  useInfiniteQuery({
    queryKey: ['transactions', params],
    initialPageParam: undefined as string | undefined,
    queryFn: ({ pageParam }) => {
      const p = new URLSearchParams(params);
      p.set('limit', '50');
      if (pageParam) p.set('before', pageParam);
      return api<TxPage>(`/api/transactions?${p}`);
    },
    getNextPageParam: (last) => last.nextCursor ?? undefined,
    staleTime: 30_000,
  });

export const useTxFacets = (enabled: boolean) =>
  useQuery({ queryKey: ['transactions', 'facets'], queryFn: () => api<TxFacets>('/api/transactions/facets'), enabled, staleTime: 60_000 });

export function useSyncAll() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: () => api<{ ok: boolean; skipped?: boolean; lastSyncAt: string | null }>('/api/sync', { method: 'POST' }),
    onSettled: () => qc.invalidateQueries(),
  });
}

export const useMe = (opts: { enabled?: boolean } = {}) =>
  useQuery({ queryKey: ['me'], queryFn: () => api<Me>('/api/auth/me'), staleTime: 5 * 60_000, enabled: opts.enabled ?? true });

export const usePeople = (enabled = true) =>
  useQuery({ queryKey: ['people'], queryFn: () => api<{ users: Person[] }>('/api/users'), enabled, staleTime: 0 });

export const usePlatformEnvs = (enabled = true) =>
  useQuery({ queryKey: ['platform-envs'], queryFn: () => api<{ environments: PlatformEnv[]; productionAvailable: boolean }>('/api/platform/environments'), enabled, staleTime: 0 });

/** Switch the active environment: every cached finance query belongs to the old one, so drop them all. */
export function useSwitchEnvironment() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (envId: string) => api<{ ok: boolean }>('/api/environments/switch', { method: 'POST', body: { envId } }),
    onSuccess: async () => {
      qc.removeQueries({ predicate: (q) => q.queryKey[0] !== 'me' });
      await qc.invalidateQueries({ queryKey: ['me'] });
    },
  });
}
