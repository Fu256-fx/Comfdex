import type { ApiWorkflow, TaskEvent } from "../types";

export class JobProgress {
  private current = "";
  private completed = new Set<string>();
  private value = 5;
  private weights: Record<string, number>;
  private regions: Set<string>;
  constructor(graph: ApiWorkflow) {
    this.regions = new Set(
      Object.entries(graph)
        .filter(([, node]) =>
          /RegionEdit|SelectionRegion/.test(node.class_type),
        )
        .map(([id]) => id),
    );
    this.weights = Object.fromEntries(
      Object.entries(graph).map(([id, node]) => [
        id,
        /RegionEdit|SelectionRegion|Sampler/.test(node.class_type)
          ? 60
          : /Encode|Decode/.test(node.class_type)
            ? 12
            : 1,
      ]),
    );
  }
  update(event: TaskEvent): { progress: number; progressPhase?: string } {
    if (event.type === "comfdex_progress" && Number.isFinite(event.fraction)) {
      this.value = Math.max(
        this.value,
        8 + Math.max(0, Math.min(1, event.fraction!)) * 82,
      );
      return { progress: this.value, progressPhase: event.phase };
    }
    if (event.type === "execution_cached")
      event.nodes?.forEach((node) => this.completed.add(node));
    if (event.type === "executing") {
      if (this.current) this.completed.add(this.current);
      this.current = event.node ?? "";
    }
    const total =
      Object.values(this.weights).reduce((sum, weight) => sum + weight, 0) || 1;
    const finished = [...this.completed].reduce(
      (sum, node) => sum + (this.weights[node] ?? 0),
      0,
    );
    const fraction =
      event.type === "progress" &&
      !this.regions.has(event.node ?? this.current) &&
      event.max &&
      Number.isFinite(event.value)
        ? Math.max(0, Math.min(0.95, event.value! / event.max))
        : 0;
    const current = (this.weights[event.node ?? this.current] ?? 0) * fraction;
    this.value = Math.max(
      this.value,
      Math.min(90, 8 + (82 * (finished + current)) / total),
    );
    return { progress: this.value };
  }
}
