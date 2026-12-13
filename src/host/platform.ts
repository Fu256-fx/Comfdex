import type { CloudOutput } from "./cloud-jobs";
import type { HostInfo } from "../types";

export type UpdaterLaunchResult = string | { error: string; pid?: number };

export interface UpdaterPlatform {
  initiator: "plugin" | "desktop";
  desktopTarget?: string;
  desktopUserDataDir?: string;
  getStagingFolder?(): Promise<any>;
  readHelper(): Promise<{ executable: Uint8Array; config: string }>;
  launch(executablePath: string, reason: string): Promise<UpdaterLaunchResult>;
  isProcessRunning?(pid: number): boolean;
}

export interface HostPlatform {
  workspaceArtifacts?(clear: boolean): Promise<{scripts: number; agent: number; runtime: number; artifactBytes: number}>;
  entrypoints?: any;
  photoshop: any;
  storage: any;
  shell: any;
  updater?: UpdaterPlatform;
  inspect?(sessionId: string): Promise<HostInfo>;
  cloudOutput?(sessionId: string): CloudOutput;
  saveImage?(bytes: Uint8Array, mime: string): Promise<{ saved: boolean }>;
}

declare function require(name: string): any;
const { entrypoints, storage, shell } = require("uxp");
export const platform: HostPlatform = {
  entrypoints,
  storage,
  shell,
  photoshop: require("photoshop"),
};
