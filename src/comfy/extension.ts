// @ts-ignore ComfyUI supplies its frontend app module at runtime.
import { app } from "../../scripts/app.js";
import { selectWorkflowProfile } from "../core/workflow-document";
import type { ApiWorkflow, WorkflowProfile } from "../types";
import { installSdpppRuntime } from "./sdppp-runtime";

installSdpppRuntime(app);

app.registerExtension({
  name: "Comfdex.UnifiedEditing",
  setup() {
    const graphToPrompt = app.graphToPrompt.bind(app);
    app.graphToPrompt = async (...args: unknown[]) => {
      const result = await graphToPrompt(...args);
      const descriptor = result.workflow?.extra?.comfdex;
      if (
        descriptor?.schemaVersion !== 1 ||
        !Array.isArray(descriptor.profiles)
      )
        return result;
      const output: ApiWorkflow = result.output;
      const profile = descriptor.profiles.find((candidate: WorkflowProfile) =>
        candidate.selectors.every(
          (selector) =>
            output[selector.nodeId]?.inputs[selector.field] === selector.value,
        ),
      );
      if (!profile) throw new Error("请选择有效的主模型和编辑模式。");
      // Remove inactive lazy inputs before server validation as well as execution.
      result.output = selectWorkflowProfile(output, profile);
      return result;
    };
  },
});
