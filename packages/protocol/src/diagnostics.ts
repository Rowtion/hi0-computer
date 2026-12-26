import type { HostMcpClientStatus } from './host-mcp.js';
import type { VmRuntimeKind } from './runtime-bootstrap.js';

export type DoctorCheckStatus = 'pass' | 'warn' | 'fail';

export interface DoctorCheckItem {
  id: string;
  label: string;
  status: DoctorCheckStatus;
  detail: string;
  advice?: string;
  code?: string;
  params?: Record<string, string | number | boolean>;
  meta?: Record<string, unknown>;
}

export interface DoctorReport {
  ok: boolean;
  version: string;
  platform: string;
  arch: string;
  runtimeKind: VmRuntimeKind;
  hubUrl: string;
  checks: DoctorCheckItem[];
  clients: {
    detected: number;
    connected: number;
    items: HostMcpClientStatus[];
  };
}
