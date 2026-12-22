// wa-sqlite ships its example VFSes as JavaScript without declarations.
declare module "@journeyapps/wa-sqlite/src/examples/OPFSCoopSyncVFS.js" {
  /** The Emscripten module `SQLiteESMFactory` resolves to; wa-sqlite types it as `any`. */
  interface WaSqliteModule {
    readonly HEAPU8: Uint8Array;
  }
  export const OPFSCoopSyncVFS: {
    create(name: string, module: WaSqliteModule): Promise<SQLiteVFS>;
  };
}
