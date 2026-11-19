import { useEffect, useRef, useState } from "react";
import { authLifecycle, authOwner } from "../lib/auth";
import { cloudSyncPreview, cloudSyncStatus, cloudSyncUpload, cloudSyncRestore } from "../lib/cloudSync";
import { createCloudSyncController } from "../lib/cloudSyncState";
import { subscribeServerEnv } from "../lib/serverEnv";

interface CloudSyncOptions {
  open: boolean;
  enabled: boolean;
  onRestored: (isCurrent: () => boolean) => void | Promise<void>;
}

export function useCloudSync(options: CloudSyncOptions) {
  const callbacks = useRef(options);
  callbacks.current = options;
  const controllerRef = useRef<ReturnType<typeof createCloudSyncController> | null>(null);
  if (!controllerRef.current) {
    controllerRef.current = createCloudSyncController({
      getOwner: () => callbacks.current.enabled ? authOwner() : null,
      preview: cloudSyncPreview,
      status: cloudSyncStatus,
      upload: cloudSyncUpload,
      restore: cloudSyncRestore,
      onRestored: (isCurrent) => callbacks.current.onRestored(isCurrent),
      onUnauthorized: () => { authLifecycle.accept(null); },
    });
  }
  const controller = controllerRef.current;
  const [state, setState] = useState(controller.current);

  useEffect(() => controller.subscribe(setState), [controller]);
  useEffect(() => {
    if (!options.open || !options.enabled) { controller.close(); return; }
    const updateOwner = () => { void controller.selectOwner(authOwner()); };
    const unsubscribeAuth = authLifecycle.subscribe(updateOwner);
    const unsubscribeEnv = subscribeServerEnv(updateOwner);
    void controller.open();
    return () => { unsubscribeAuth(); unsubscribeEnv(); controller.close(); };
  }, [controller, options.open, options.enabled]);

  return { state, controller };
}
