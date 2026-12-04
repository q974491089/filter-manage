import { invoke } from "./ipc";

/** Safe native summaries; no account credentials or private file tokens enter JS. */
export interface SyncPreview {
  localVersion: string;
  presetCount: number;
  iccCount: number;
  uniqueIccCount: number;
  totalBytes: number;
  warnings: string[];
  canUpload: boolean;
}

export interface SyncStatus {
  revision: number;
  updatedAt: string | null;
  presetCount: number;
  iccCount: number;
  shortcutCount?: number;
  processRuleCount?: number;
}

export interface SyncUploadResult extends SyncStatus {
  uploadedFiles: number;
  reusedFiles: number;
}

export interface SyncRestoreResult {
  restoredPresets: number;
  installedFiles: number;
  reusedFiles: number;
  warnings: string[];
}

export interface SyncUploadArgs {
  baseRevision: number;
  expectedLocalVersion: string;
  includeAutomation: boolean;
}

export interface SyncRestoreArgs {
  revision: number;
  expectedLocalVersion: string;
  includeAutomation: boolean;
}

export type AutoSyncPhase =
  | "disabled"
  | "idle"
  | "pending"
  | "syncing"
  | "synced"
  | "paused_conflict"
  | "paused_invalid"
  | "error";

export type SyncDivergenceReason =
  | "remote_newer"
  | "local_changed"
  | "unaligned_new_device";

export interface SyncDivergence {
  reason: SyncDivergenceReason;
  localPresetCount: number;
  localIccCount: number;
  remoteRevision: number;
  remotePresetCount: number;
  remoteIccCount: number;
  remoteUpdatedAt: string | null;
}

export interface AutoSyncState {
  enabled: boolean;
  includeAutomation: boolean;
  phase: AutoSyncPhase;
  message: string | null;
  lastSyncedRevision: number | null;
  lastSyncedAt: string | null;
  remoteUpdateAvailable: boolean;
  remoteRevision: number | null;
  divergence: SyncDivergence | null;
}

export interface AutoSyncConfigArgs {
  enabled: boolean;
  includeAutomation: boolean;
}

export const cloudSyncPreview = () => invoke<SyncPreview>("cloud_sync_preview");
export const cloudSyncStatus = () => invoke<SyncStatus>("cloud_sync_status");
export const cloudSyncUpload = (args: SyncUploadArgs) => invoke<SyncUploadResult>("cloud_sync_upload", { ...args });
export const cloudSyncRestore = (args: SyncRestoreArgs) => invoke<SyncRestoreResult>("cloud_sync_restore", { ...args });
export const cloudSyncGetAutoState = () => invoke<AutoSyncState>("cloud_sync_get_auto_state");
export const cloudSyncSetAutoConfig = (args: AutoSyncConfigArgs) =>
  invoke<AutoSyncState>("cloud_sync_set_auto_config", { ...args });
export const cloudSyncCheckRemote = () => invoke<SyncStatus>("cloud_sync_check_remote");
