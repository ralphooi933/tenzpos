export interface CheckResult { name: string; ok: boolean; detail: string }
export const REQUIRED_ENV_NAMES: string[];
export function checkNoSecretFiles(trackedFiles: string[]): CheckResult;
export function checkSignupOff(configToml: string): CheckResult;
export function checkMigrations(fileNames: string[]): CheckResult;
export function checkDist(exists: (path: string) => boolean): CheckResult;
export function checkEnvExample(text: string, required?: string[]): CheckResult;
export function checkAndroidVersion(gradle: string, packageVersion: string): CheckResult;
export const DEMO_MARKERS: string[];
export function checkNoDemoInBuild(files: Array<{ path: string; data: Uint8Array | string }>): CheckResult;
export function buildProductionFiles(): Array<{ path: string; data: Uint8Array }>;
export function formatResult(r: CheckResult): string;
export function runChecks(): CheckResult[];
export function checkNoCleartext(capJson: string | null, manifest: string, xmlConfigs?: Array<{ path: string; text: string }>): CheckResult;
