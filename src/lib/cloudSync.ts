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

export const cloudSyncPreview = () => invoke<SyncPreview>("cloud_sync_preview");
export const cloudSyncStatus = () => invoke<SyncStatus>("cloud_sync_status");
export const cloudSyncUpload = (args: SyncUploadArgs) => invoke<SyncUploadResult>("cloud_sync_upload", { ...args });
export const cloudSyncRestore = (args: SyncRestoreArgs) => invoke<SyncRestoreResult>("cloud_sync_restore", { ...args });
