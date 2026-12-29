import type { Item } from './payload.ts'

export interface StoredItem extends Item {
  id: number
  receivedAt: number
}

const STORE = 'items'

const openDatabase = (): Promise<IDBDatabase> =>
  new Promise((resolve, reject) => {
    const request = indexedDB.open('qr-drop', 1)
    request.onupgradeneeded = () => {
      request.result.createObjectStore(STORE, { keyPath: 'id', autoIncrement: true })
    }
    request.onsuccess = () => resolve(request.result)
    request.onerror = () => reject(request.error)
  })

const run = async <T>(
  mode: IDBTransactionMode,
  action: (store: IDBObjectStore) => IDBRequest<T> | void,
): Promise<T | undefined> => {
  const database = await openDatabase()
  try {
    return await new Promise((resolve, reject) => {
      const transaction = database.transaction(STORE, mode)
      const request = action(transaction.objectStore(STORE))
      transaction.oncomplete = () => resolve(request?.result)
      transaction.onerror = transaction.onabort = () => reject(transaction.error)
    })
  } finally {
    database.close()
  }
}

/** Newest first. */
export const getItems = async (): Promise<StoredItem[]> =>
  ((await run<StoredItem[]>('readonly', (store) => store.getAll())) ?? []).reverse()

export const saveItems = (items: Item[]) =>
  run('readwrite', (store) => {
    // Added in reverse so the list shows them in the order they were sent
    for (const item of [...items].reverse()) store.add({ ...item, receivedAt: Date.now() })
  })

export const deleteItem = (id: number) => run('readwrite', (store) => store.delete(id))
