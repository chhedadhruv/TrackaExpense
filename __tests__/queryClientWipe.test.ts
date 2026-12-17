/**
 * The query cache lives in one MMKV storage that is never deleted: freeing the native object
 * while JavaScript still holds it crashes the app inside MMKV's lock. Clearing wipes it in place.
 */
import {beforeEach, describe, expect, it, jest} from '@jest/globals';

jest.mock('react-native-mmkv', () => {
  const store = new Map<string, string>();
  const calls = {
    create: jest.fn(),
    delete: jest.fn(),
    clearAll: jest.fn(() => store.clear()),
    trim: jest.fn(),
  };
  return {
    __esModule: true,
    __mock: {store, calls},
    createMMKV: (...args: unknown[]) => {
      calls.create(...args);
      return {
        getString: (key: string) => store.get(key),
        set: (key: string, value: string) => {
          store.set(key, value);
        },
        remove: (key: string) => store.delete(key),
        getAllKeys: () => Array.from(store.keys()),
        clearAll: calls.clearAll,
        trim: calls.trim,
      };
    },
    deleteMMKV: (...args: unknown[]) => calls.delete(...args),
  };
});

jest.mock('../src/data/timestampCodec', () => ({
  encodeTimestamps: (value: unknown) => value,
  decodeTimestamps: (value: unknown) => value,
}));

import * as mmkv from 'react-native-mmkv';
import {clearCachedData} from '../src/data/queryClient';

const {store, calls} = (
  mmkv as unknown as {
    __mock: {
      store: Map<string, string>;
      calls: Record<'create' | 'delete' | 'clearAll' | 'trim', jest.Mock>;
    };
  }
).__mock;

describe('clearCachedData', () => {
  beforeEach(() => {
    store.clear();
    calls.delete.mockClear();
    calls.clearAll.mockClear();
    calls.trim.mockClear();
  });

  it('opened the storage once and never deletes or reopens it', () => {
    expect(calls.create).toHaveBeenCalledTimes(1);
    store.set('tracka-query-cache', '{"transactions":[]}');
    clearCachedData();
    clearCachedData();
    expect(calls.delete).not.toHaveBeenCalled();
    expect(calls.create).toHaveBeenCalledTimes(1);
  });

  it('empties and trims the storage in place when it holds data', () => {
    store.set('tracka-query-cache', '{"transactions":[]}');
    store.set('other', 'value');
    clearCachedData();
    expect(calls.clearAll).toHaveBeenCalledTimes(1);
    expect(calls.trim).toHaveBeenCalledTimes(1);
    expect(Array.from(store.keys())).toEqual([]);
  });

  it('leaves an already empty storage alone, as on a first launch', () => {
    clearCachedData();
    expect(calls.clearAll).not.toHaveBeenCalled();
    expect(calls.trim).not.toHaveBeenCalled();
    expect(calls.delete).not.toHaveBeenCalled();
  });
});
