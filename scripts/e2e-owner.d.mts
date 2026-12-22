export interface StandConfig {
  origin: string;
  proxy: string;
  masked: string;
  scope: string;
  price: number;
}
export function standConfig(env: NodeJS.ProcessEnv): StandConfig;
export type OwnerRequest = (
  path: string, opts: {method: string; body?: unknown}
) => Promise<{status: number; json: {success: boolean; data: unknown}}>;
export function connectStandObject(cfg: StandConfig, request: OwnerRequest, readKey: () => string): Promise<{name:string;proxyId:number}>;
