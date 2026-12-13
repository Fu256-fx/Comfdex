export type SectionId = "basic" | "workflow" | "prompt" | "cloud";
export type ThemeId = "codex" | "claude" | "harness" | "ps-blue";
export type ConnectionStatus =
  | "disconnected"
  | "connecting"
  | "ready"
  | "busy"
  | "error";
export type InputSource = "selection" | "layer" | "document" | "file";
export type TaskStatus =
  | "created"
  | "validating"
  | "uploading"
  | "queued"
  | "running"
  | "cancelling"
  | "downloading"
  | "writing"
  | "completed"
  | "failed"
  | "cancelled"
  | "write-pending";
export interface Bounds {
  x: number;
  y: number;
  width: number;
  height: number;
}
export interface DocumentRef {
  id: number;
  sessionId: string;
  name: string;
  width: number;
  height: number;
  layerIds: number[];
  selection?: Bounds | null;
  activeLayerBounds?: Bounds | null;
}
export interface ImageInputOptions {
  kind: InputSource;
  range: "auto" | "selection" | "document" | "layer";
  mask: "selection" | "layer-mask" | "layer-alpha" | "none";
}
export interface CapturedInput {
  image: string;
  previewDataUrl?: string;
  mask?: string;
  bounds: Bounds;
  document: DocumentRef;
  noSelection: boolean;
  bitDepth?: 8 | 16 | 32;
}
export interface ReferenceImage {
  name: string;
  label: string;
  previewDataUrl: string;
  width?: number;
  height?: number;
  noSelection?: boolean;
}
export interface BasicJobRequest {
  expectedDocumentId?: number;
  requestId: string;
  url: string;
  path: string;
  workflowText?: string;
  toolId: string;
  profileId: string;
  fullReference: boolean;
  repairGrid?: boolean;
  workflowInputNodes?: string[];
  workflowOutputNode?: string;
  workflowSelectionRequired?: boolean;
  workflowOutputRange?: "selection" | "document";
  workflowPreserveColor?: boolean;
  workflowPreserveAlpha?: boolean;
  workflowPrimaryInputNode?: string;
  losslessWorkflow?: boolean;
  preserve16Bit?: boolean;
  workflowCanvasText?: string;
  values: { nodeId: string; field: string; value: string | number | boolean }[];
}
export interface BasicJob {
  label?: string;
  documentName?: string;
  createdAt?: number;
  queuePosition?: number;
  engine?: "local" | "cloud";
  id: string;
  requestId?: string;
  enqueued?: boolean;
  accepted?: boolean;
  toolId: string;
  status: TaskStatus;
  message: string;
  promptId?: string;
  output?: GeneratedAsset;
  layerId?: number;
  layerIds?: number[];
  noSelection?: boolean;
  progress?: number;
  progressPhase?: string;
  canRetry?: boolean;
  cancelFailed?: boolean;
  errorCode?: string;
  workflowOutputs?: Record<string, unknown>;
  naturalColorResults?: import("./core/natural-color").NaturalColorResult[];
}
export interface CloudJob extends BasicJob {
  hasImage: boolean;
  hasPhotoshopSource?: boolean;
  serviceId?: string;
  modelId?: string;
  writing?: boolean;
  returned?: boolean;
}
export interface TaskList {
  local: BasicJob[];
  cloud: CloudJob[];
}
export interface ImageInputRef {
  kind: InputSource;
  document?: DocumentRef;
  layerIds?: number[];
  bounds?: Bounds;
  role: "primary" | "reference" | "mask";
}
export interface GeneratedAsset {
  filename: string;
  subfolder: string;
  type: "output" | "temp";
  nodeId: string;
  mime?: string;
  bounds?: Bounds;
}
export interface ComfdexTask {
  taskId: string;
  clientId: string;
  engine: "comfyui" | "cloud";
  toolId: string;
  source: ImageInputRef[];
  destination: { mode: "new-layer" | "new-document"; document?: DocumentRef };
  params: Record<string, unknown>;
  status: TaskStatus;
  providerTaskId?: string;
  createdAt: string;
  updatedAt: string;
  error?: { code: string; message: string; retryable: boolean };
}
export interface WorkflowNode {
  class_type: string;
  inputs: Record<string, unknown>;
  _meta?: {
    title?: string;
    comfdex_hint?: string;
    comfdex_mask?: string;
    comfdex_source?: {
      documentId: number;
      bounds: Bounds;
      document?: DocumentRef;
      image?: string;
    };
  };
}
export type ApiWorkflow = Record<string, WorkflowNode>;
export interface NodeDefinition {
  input?: {
    required?: Record<string, unknown[]>;
    optional?: Record<string, unknown[]>;
  };
  output_node?: boolean;
  output?: string[];
  input_order?: { required?: string[]; optional?: string[] };
}
export type NodeCatalog = Record<string, NodeDefinition>;
export interface WorkflowBinding {
  key: string;
  nodeId: string;
  field: string;
  type: "text" | "integer" | "number" | "image" | "boolean";
  label: string;
  source?: "parameter" | "photoshop-layer" | "file";
  value?: string | number | boolean;
  hidden?: boolean;
}
export interface WorkflowPreset {
  schemaVersion: 1;
  id: string;
  name: string;
  workflow: ApiWorkflow;
  bindings: WorkflowBinding[];
  outputs: string[];
  createdAt: string;
  descriptor?: WorkflowDescriptor;
  profileId?: string;
  canvasText?: string;
}
export interface WorkflowControl {
  nodeId: string;
  field: string;
  label: string;
  hint?: string;
  maskChannel?: string;
  options?: string[];
  when?: { nodeId: string; field: string; value: string | number | boolean };
}
export interface WorkflowProfile {
  id: string;
  model: string;
  mode: string;
  selectors: { nodeId: string; field: string; value: boolean }[];
  controls: WorkflowControl[];
}
export interface WorkflowDescriptor {
  declaration?: "comfdex";
  profiles?: WorkflowProfile[];
  sdppp?: boolean;
  controls?: WorkflowControl[];
  photoshopSelection?: {
    inputNode: string;
    outputNode: string;
    outputRange?: "selection" | "document";
  };
}
export interface WorkflowDocument {
  workflow: ApiWorkflow;
  descriptor: WorkflowDescriptor;
}
export interface ServerWorkflow {
  path: string;
  size: number;
  modified: number;
}
export interface ValidationResult {
  valid: boolean;
  errors: string[];
  warnings: string[];
  missingNodes: string[];
  outputs: string[];
}
export type CliEngineId = "codex" | "agy" | "claude";
export type CliEffort = "default" | "low" | "medium" | "high" | "xhigh" | "max";
export interface CliBridgeConfig {
  enabled: boolean;
  engine: CliEngineId;
  model?: string;
  effort?: CliEffort;
  commands?: Partial<Record<CliEngineId, string>>;
  workingDirectory?: string;
}
export interface AppConfig {
  cliBridge?: CliBridgeConfig;
  updateSource?: "auto" | "mirror" | "github";
  updateMirrorUrl?: string;
  schemaVersion: 1;
  comfyUrl: string;
  localOnly: boolean;
  theme: ThemeId;
  grsDefaultAdded?: boolean;
  grsImageCatalogVersion?: number;
  repairGrid?: boolean;
  completionSound?: boolean;
  completionSoundVolume?: number;
  naturalColor?: boolean;
  naturalColorSettings?: import("./core/natural-color").NaturalColorSettings;
  cloudModelKey?: string;
}
export interface PromptFavorite {
  id: string;
  name: string;
  text: string;
}
export interface BasicWorkflowSource {
  name: string;
  text: string;
}
export interface CustomBasicTool {
  id: string;
  name: string;
  note: string;
  icon: string;
  source: BasicWorkflowSource;
}
export interface StoredState {
  schemaVersion: 1;
  config: AppConfig;
  presets: WorkflowPreset[];
  favorites: PromptFavorite[];
  promptSkills: import("./core/prompt-chat").PromptSkill[];
  apiServices: import("./services/api-center").ApiService[];
  basicWorkflows: Record<string, BasicWorkflowSource>;
  basicTools: CustomBasicTool[];
}
export interface HostInfo {
  connected: boolean;
  version?: string;
  document: DocumentRef | null;
  bridgeVersion: 1;
}
export interface ExportedImage {
  bytes: Uint8Array;
  mime: "image/png";
  document: DocumentRef;
  bounds: Bounds;
}
export interface PhotoshopBridge {
  inspect(): Promise<HostInfo>;
  getSource(input: ImageInputRef): Promise<ExportedImage>;
  addAsNewLayer(
    asset: GeneratedAsset,
    destination: ComfdexTask["destination"],
  ): Promise<void>;
  createDocument(asset: GeneratedAsset): Promise<void>;
}
export interface TaskEvent {
  type: string;
  promptId: string;
  value?: number;
  max?: number;
  node?: string | null;
  nodes?: string[];
  fraction?: number;
  phase?: string;
}
