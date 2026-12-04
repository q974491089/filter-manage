import { useCallback, useEffect, useRef, useState } from "react";
import { listen } from "@tauri-apps/api/event";
import { authLifecycle, authOwner } from "../lib/auth";
import {
  cloudSyncGetAutoState,
  cloudSyncPreview,
  cloudSyncRestore,
  cloudSyncSetAutoConfig,
  cloudSyncStatus,
  cloudSyncUpload,
  type AutoSyncState,
} from "../lib/cloudSync";
import { createCloudSyncController } from "../lib/cloudSyncState";
import { subscribeServerEnv } from "../lib/serverEnv";

interface CloudSyncOptions {
  open: boolean;
  enabled: boolean;
  onRestored: (isCurrent: () => boolean) => void | Promise<void>;
}

const DEFAULT_AUTO_STATE: AutoSyncState = {
  enabled: false,
  includeAutomation: true,
  phase: "disabled",
  message: null,
  lastSyncedRevision: null,
  lastSyncedAt: null,
  remoteUpdateAvailable: false,
  remoteRevision: null,
  divergence: null,
};

const stripErrorPrefix = (error: unknown) =>
  (error instanceof Error ? error.message : String(error)).replace(/^[a-z_]+:/, "").trim();

export function useCloudSync(options: CloudSyncOptions) {
  const callbacks = useRef(options);
  callbacks.current = options;
  const controllerRef = useRef<ReturnType<typeof createCloudSyncController> | null>(null);
  if (!controllerRef.current) {
    controllerRef.current = createCloudSyncController({
      getOwner: () => (callbacks.current.enabled ? authOwner() : null),
      preview: cloudSyncPreview,
      status: cloudSyncStatus,
      upload: cloudSyncUpload,
      restore: cloudSyncRestore,
      onRestored: (isCurrent) => callbacks.current.onRestored(isCurrent),
      onUnauthorized: () => {
        authLifecycle.accept(null);
      },
    });
  }
  const controller = controllerRef.current;
  const [state, setState] = useState(controller.current);
  const [autoState, setAutoState] = useState<AutoSyncState>(DEFAULT_AUTO_STATE);
  const [autoBusy, setAutoBusy] = useState(false);
  const autoBusyRef = useRef(false);
  const [alignmentNotice, setAlignmentNotice] = useState<string | null>(null);
  const autoStateRef = useRef(autoState);
  autoStateRef.current = autoState;

  useEffect(() => controller.subscribe(setState), [controller]);

  useEffect(() => {
    if (state.result) setAlignmentNotice(null);
  }, [state.result]);

  useEffect(() => {
    if (!options.open || !options.enabled) {
      controller.close();
      setAlignmentNotice(null);
      return;
    }
    let active = true;
    const syncAutoState = () => {
      void cloudSyncGetAutoState()
        .then((next) => {
          if (!active) return;
          setAutoState(next);
          controller.setIncludeAutomation(next.includeAutomation);
        })
        .catch(() => {});
    };

    const updateOwner = () => {
      setAlignmentNotice(null);
      void controller.selectOwner(authOwner());
      syncAutoState();
    };

    const unsubscribeAuth = authLifecycle.subscribe(updateOwner);
    const unsubscribeEnv = subscribeServerEnv(updateOwner);
    const unlistenPromise = listen<AutoSyncState>("cloud-sync-auto-state", (event) => {
      if (!active) return;
      const payload = event.payload;
      setAutoState(payload);
      if (payload.enabled || payload.phase === "synced") {
        setAlignmentNotice(null);
      }
      // If background auto-sync just committed a newer revision while the panel is open, refresh cards.
      const currentCloud = controller.current().cloud;
      if (
        payload.phase === "synced" &&
        payload.lastSyncedRevision !== null &&
        currentCloud !== null &&
        payload.lastSyncedRevision !== currentCloud.revision &&
        !controller.current().busy
      ) {
        void controller.refresh();
      }
    });

    void controller.open();
    syncAutoState();

    return () => {
      active = false;
      unsubscribeAuth();
      unsubscribeEnv();
      void unlistenPromise.then((unlisten) => unlisten()).catch(() => {});
      controller.close();
    };
  }, [controller, options.open, options.enabled]);

  const setAutoEnabled = useCallback(
    async (enabled: boolean) => {
      if (autoBusyRef.current || controller.current().busy || autoStateRef.current.phase === "syncing") return;
      autoBusyRef.current = true;
      setAutoBusy(true);
      setAlignmentNotice(null);
      try {
        const next = await cloudSyncSetAutoConfig({
          enabled,
          includeAutomation: controller.current().includeAutomation,
        });
        setAutoState(next);
      } catch (error) {
        setAlignmentNotice(stripErrorPrefix(error));
      } finally {
        autoBusyRef.current = false;
        setAutoBusy(false);
      }
    },
    [controller],
  );

  const setIncludeAutomation = useCallback(
    async (includeAutomation: boolean) => {
      if (autoBusyRef.current || controller.current().busy || autoStateRef.current.phase === "syncing") return;
      autoBusyRef.current = true;
      setAutoBusy(true);
      controller.setIncludeAutomation(includeAutomation);
      try {
        const next = await cloudSyncSetAutoConfig({
          enabled: autoStateRef.current.enabled,
          includeAutomation,
        });
        setAutoState(next);
      } catch {
        // Keep UI choice locally if persistence fails transiently.
      } finally {
        autoBusyRef.current = false;
        setAutoBusy(false);
      }
    },
    [controller],
  );

  return {
    state,
    controller,
    autoState,
    autoBusy,
    alignmentNotice,
    setAutoEnabled,
    setIncludeAutomation,
  };
}
