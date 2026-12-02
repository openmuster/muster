/**
 * Where a board keeps the bytes of its files, by ID: the sha256 of the bytes, in hex. The board writes each
 * file once and never changes or deletes one, so a store needs no more than these two calls. The default is
 * the folder beside the board's file; give another with `board({ files })` or `file({ files })`.
 *
 * The shape follows `BlobStore` in @vercel/board's `server/blob.ts` (Apache-2.0, Copyright Vercel, Inc.).
 */
export type FileStore = {
  /**
   * Where the files are, such as `s3://bucket/prefix`. The board keeps it, and a process that opens the board
   * with no store, or another one, is refused files instead of looking in the wrong place.
   */
  readonly name: string
  /** Stores the bytes under `id`. Called again with the same bytes, it may do nothing. Throws when it can't. */
  put(id: string, bytes: Uint8Array): Promise<void>
  /** The bytes under `id`, or null when there are none. Throws when the store can't be reached, which is not the same. */
  get(id: string): Promise<Uint8Array | null>
  /**
   * The store this one takes over from, by its `name`: say it once you have copied the files across, and the
   * board keeps this one's name from then on. `'disk'` is the folder beside the board's file.
   */
  readonly replaces?: string
}

/** The folder beside the board's file, which a board uses when given no store: name it to move files back from another. */
export const DISK = 'disk'

/** A store in this process's memory, for tests: gone with the process. */
export function memoryFiles(options: { name?: string; replaces?: string } = {}): FileStore {
  const held = new Map<string, Uint8Array>()
  return {
    name: options.name ?? 'memory',
    ...(options.replaces ? { replaces: options.replaces } : {}),
    put: async (id, bytes) => void held.set(id, bytes.slice()),
    get: async (id) => held.get(id)?.slice() ?? null,
  }
}

/**
 * Moves a board's files back to the folder beside its file from the store named `from`, once you have copied
 * them there: the board forgets the store, and needs none from then on.
 */
export function backToDisk(from: string): FileStore {
  const unused = async (): Promise<never> => {
    throw new Error('backToDisk is not a store: the board uses its folder.')
  }
  return { name: DISK, replaces: from, put: unused, get: unused }
}
