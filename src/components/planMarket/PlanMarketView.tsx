import type { AuthSession } from "../../lib/auth";
import type { PlanColorParams } from "../../lib/planMarket";
import type { ApiEnv } from "../../lib/serverEnv";

export interface LocalPlanConfig {
  name: string;
  icon?: string;
  brightness: number;
  contrast: number;
  gamma: number;
  digital_vibrance: number;
  rgb_r?: number;
  rgb_g?: number;
  rgb_b?: number;
  resolution?: string | null;
  icc_profile: string | null;
}

export interface PlanMarketViewProps {
  publishEnabled: boolean;
  session: AuthSession | null;
  apiEnv: ApiEnv;
  configs: LocalPlanConfig[];
  currentColor: PlanColorParams;
  currentResolution: string | null;
  activeProfile: string;
  selectedDeviceId?: string;
  onOpenLogin: () => void;
  onPlanImported: (name: string, importedIcc: boolean) => Promise<void> | void;
  onApplyImportedConfig: (name: string) => Promise<void>;
  showToast: (type: "success" | "error", text: string) => void;
}

export default function PlanMarketView(_props: PlanMarketViewProps) {
  return (
    <section
      data-components="PlanMarketView"
      data-name="plan-market-view"
      className="pt-16 h-screen overflow-hidden bg-background text-on-surface"
    />
  );
}
