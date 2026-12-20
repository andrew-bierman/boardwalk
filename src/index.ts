// The package root: `cf()`, the D1 board directory, layered Cloudflare auth,
// and the multi-board Worker handler.
export { cf } from "./cf.ts";
export type { CfBinding, CfObjectStub, CfOptions, CfTransport } from "./cf.ts";
export { createLayeredAuthenticator } from "./auth/layered.ts";
export type {
  AuthenticatedPrincipal,
  AuthRequestLike,
  LayeredAuthConfig,
  LayeredAuthenticator,
} from "./auth/layered.ts";
export {
  applyDirectoryMigrations,
  createBoardDirectory,
  createDirectoryDb,
  validateBoardSlug,
} from "./directory/directory.ts";
export type {
  BoardDirectory,
  BoardDirectoryEntry,
  BoardDirectoryOptions,
  CreateBoardInput,
  D1DatabaseLike,
  D1PreparedStatementLike,
  DirectoryDrizzleDb,
  ListBoardsOptions,
  ListBoardsResult,
  UpdateBoardInput,
} from "./directory/directory.ts";
export {
  boards,
  DIRECTORY_MIGRATION_SQL,
  directorySchema,
} from "./directory/schema.ts";
export type { DirectorySchema } from "./directory/schema.ts";
export { createBoardWorker } from "./multi-board.ts";
export type {
  BoardWorkerEnv,
  MultiBoardHandlerOptions,
} from "./multi-board.ts";
export { dataKey, MemoryBlobStore, R2BlobStore } from "./storage/blob.ts";
export type {
  BlobHead,
  BlobObject,
  BlobStore,
  R2BucketLike,
  R2ObjectBodyLike,
  R2ObjectLike,
} from "./storage/blob.ts";
