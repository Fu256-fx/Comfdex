import type { CloudOutput } from "./cloud-jobs";
import type { CliBridgeConfig, HostInfo } from "../types";
import type { CliDetection, CliRequest } from "../core/cli-config";
import type { ChatStopSignal } from "../core/prompt-chat";
import { createUxpCliBridge } from "./cli-bridge";

export interface CliBridge {
  detect(config: CliBridgeConfig, signal?: ChatStopSignal): Promise<CliDetection>;
  run(request: CliRequest, signal?: ChatStopSignal): Promise<string>;
}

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
  cliBridge?: CliBridge;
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
  cliBridge: createUxpCliBridge(storage, shell),
  entrypoints,
  storage,
  shell,
  photoshop: require("photoshop"),
};
