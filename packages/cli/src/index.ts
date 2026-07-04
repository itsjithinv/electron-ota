// electron-ota CLI — programmatic API. The bin wraps these with commander;
// tests and the e2e harness call them directly.

export { buildProgram } from './program';
export { runInit, type InitOptions } from './commands/init';
export { runKeysGenerate, runKeysRotate } from './commands/keys';
export { runUpdate, type UpdateOptions, type UpdateResult } from './commands/update';
export {
  runPromote,
  runRollback,
  type PromoteOptions,
  type RollbackOptions,
} from './commands/deploys';
export { runStatus, runChannelList } from './commands/status';
export {
  runLogin,
  runCloudSetup,
  runCloudUpdate,
  runCloudPromote,
  runCloudRollout,
  runCloudRollback,
  runCloudStatus,
  type CloudUpdateOptions,
} from './commands/cloud';
export { CloudClient, loadCloudToken, saveCloudToken, CLOUD_TOKEN_ENV } from './cloud';
export { runReleaseBinary, type ReleaseBinaryOptions } from './commands/release-binary';
export { warnOnSuspiciousRuntime } from './runtime-warning';
export { loadConfig, saveConfig, cliConfigSchema, type CliConfig, CONFIG_FILENAME } from './config';
export { createDeterministicZip } from './zip';
export { loadPrivateKey, PRIVATE_KEY_ENV } from './keys';
export {
  createSigner,
  LocalKeySigner,
  SecretsManagerSigner,
  type Signer,
  type SecretsManagerClientLike,
  type SecretsManagerSignerOptions,
} from './signer';
export { CliError, defaultContext, type CliContext } from './context';
