import {QueryClient} from '@tanstack/react-query';
import {createSyncStoragePersister} from '@tanstack/query-sync-storage-persister';
import type {PersistQueryClientProviderProps} from '@tanstack/react-query-persist-client';
import {createMMKV} from 'react-native-mmkv';
import {decodeTimestamps, encodeTimestamps} from './timestampCodec';

/**
 * The app's one query cache. The data in it is filled by live Firestore listeners (see
 * DataSync.tsx), so it is never "stale" in the query sense: nothing refetches on mount or on
 * focus, and a failed read is not retried by the library (the screen offers Retry).
 *
 * The cache is saved to MMKV, so a cold start shows the last known data at once, also offline,
 * until the listeners deliver the current data. It holds only the signed-in person's own data and
 * is wiped on sign-out.
 */

const SEVEN_DAYS = 1000 * 60 * 60 * 24 * 7;

export const queryClient = new QueryClient({
  defaultOptions: {
    queries: {
      gcTime: SEVEN_DAYS,
      staleTime: Infinity,
      retry: false,
      refetchOnMount: false,
      refetchOnReconnect: false,
      refetchOnWindowFocus: false,
    },
  },
});

/** Only these kinds of data are saved to disk. Add a kind here when its screen moves over. */
export const PERSISTED_KINDS = [
  'user',
  'transactions',
  'savingsHistory',
  'tags',
  'categories',
  'groups',
  'invitations',
  'groupSplits',
  'splitHistory',
  'iouFrom',
  'iouTo',
] as const;
for (const kind of PERSISTED_KINDS) {
  queryClient.setQueryDefaults([kind], {meta: {persist: true}});
}

const STORAGE_ID = 'query-cache';

// One instance for the life of the app. It is never deleted or replaced: deleting an MMKV storage
// frees the native object, and any JavaScript reference still pointing at it then crashes the app
// inside MMKV's lock (the `mmkv::ThreadLock::lock` crash seen in Sentry on iOS).
const storage = createMMKV({id: STORAGE_ID});

const persister = createSyncStoragePersister({
  storage: {
    getItem: key => storage.getString(key) ?? null,
    setItem: (key, value) => storage.set(key, value),
    removeItem: key => {
      storage.remove(key);
    },
  },
  key: 'tracka-query-cache',
  throttleTime: 1000,
  serialize: client => JSON.stringify(encodeTimestamps(client)),
  deserialize: text => decodeTimestamps(JSON.parse(text)) as never,
});

/**
 * Bump `buster` when the shape of cached data changes: an old cache is then dropped instead of
 * being read by code that expects the new shape.
 */
export const persistOptions: PersistQueryClientProviderProps['persistOptions'] =
  {
    persister,
    maxAge: SEVEN_DAYS,
    buster: 'v1',
    dehydrateOptions: {
      shouldDehydrateQuery: query =>
        query.meta?.persist === true && query.state.status === 'success',
    },
  };

/**
 * Drops everything cached, in memory and on disk. Called whenever nobody is signed in. When the
 * file holds something it is emptied in place (`clearAll`) and shrunk to its minimum size
 * (`trim`), which discards the old text beyond the first page. When it is already empty, as on
 * a first launch, the storage is not touched at all.
 */
export const clearCachedData = (): void => {
  const hadData = storage.getAllKeys().length > 0;
  queryClient.clear();
  persister.removeClient();
  if (hadData) {
    storage.clearAll();
    storage.trim();
  }
};
